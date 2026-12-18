import { ReedSolomon } from "./rs.js";

// Fixed QR version 6-L for the ASCII pairing URL (134 bytes max). Mask 0.
// It uses the same field and first generator root as our tile codec.
export function drawCode(canvas, url) {
  const bytes = new TextEncoder().encode(url);
  if (bytes.length > 134) throw Error("The pairing URL is too long.");
  const raw = new Uint8Array(136);
  raw[0] = 0x40 | bytes.length >>> 4;
  raw[1] = bytes.length << 4;
  for (let i = 0; i < bytes.length; i++) {
    raw[i + 1] |= bytes[i] >>> 4;
    raw[i + 2] = bytes[i] << 4;
  }
  for (let i = bytes.length + 2; i < 136; i++) raw[i] = (i - bytes.length) % 2 ? 17 : 236;
  const rs = new ReedSolomon(86, 68);
  const blocks = [rs.encode(raw.slice(0, 68)), rs.encode(raw.slice(68))];
  const grid = Array.from({length:41}, () => new Int8Array(41).fill(-1));
  for (let i = 0; i < 41; i++) grid[6][i] = grid[i][6] = 1 - i % 2;
  for (const [x,y,r] of [[3,3,4], [37,3,4], [3,37,4], [34,34,2]]) {
    for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) {
      const d = Math.max(Math.abs(i), Math.abs(j));
      if (grid[y+j] && grid[y+j][x+i] !== undefined)
        grid[y+j][x+i] = +(r === 2 ? d !== 1 : d !== 2 && d !== 4);
    }
  }
  for (let i = 0; i < 15; i++) {
    const bit = (0x77c4 >>> i) & 1;
    if (i < 8) grid[i < 6 ? i : i+1][8] = grid[8][40-i] = bit;
    else grid[8][i === 8 ? 7 : 14-i] = grid[26+i][8] = bit;
  }
  grid[33][8] = 1;
  let n = 0, up = true;
  for (let right = 40; right > 0; right -= 2, up = !up) {
    if (right === 6) right--;
    for (let j = 0; j <= 40; j++) {
      const y = up ? 40-j : j;
      for (let x = right; x >= right-1; x--) {
        if (grid[y][x] !== -1) continue;
        const byte = blocks[(n >>> 3) & 1][n >>> 4];
        grid[y][x] = ((byte >>> (7 - (n & 7))) & 1) ^ (1 - (x + y) % 2);
        n++;
      }
    }
  }
  canvas.width = canvas.height = 490;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "white";
  ctx.fillRect(0,0,490,490);
  ctx.fillStyle = "#0b1622";
  grid.forEach((row,y) => row.forEach((bit,x) => {
    if (bit) ctx.fillRect(40+x*10, 40+y*10, 10, 10);
  }));
}

const base64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+","-").replaceAll("/","_").replace(/=+$/, "");
const invitation = /^[0-9a-f]{32}\.[\w-]{43}$/;
const preference = "sealed.optics.role";

// A scanned invitation overrides the saved role. Store only a role, never
// the private link, room or key. Explicit routes also work without storage.
export function entry(url, browser) {
  const hash = url.hash.slice(1);
  const token = invitation.test(hash) ? hash : "";
  let role = url.searchParams.has("receive") ? "receive" : url.searchParams.has("send") ? "send" : null;
  if (hash) role = "receive";
  try {
    if (!role) role = browser.localStorage.getItem(preference);
    else if (!hash || token) browser.localStorage.setItem(preference,role);
  } catch { /* Private browsing can disable storage. */ }
  const camera = role === "receive";
  return { camera, home:camera ? "/?receive" : "/?send", token, invalid:!!hash && !token };
}

// Never navigate to scanned text. Accept only this deployment's exact link.
export function scannedToken(text, origin) {
  const prefix = origin + "/#";
  if (typeof text !== "string" || !text.startsWith(prefix)) return "";
  const token = text.slice(prefix.length);
  return invitation.test(token) ? token : "";
}

export async function session(camera, hash = "") {
  if (camera && !invitation.test(hash)) throw Error("Invalid pairing link. Scan the screen again.");
  const room = camera ? hash.slice(0,32) :
    [...crypto.getRandomValues(new Uint8Array(16))].map(v => v.toString(16).padStart(2,"0")).join("");
  const raw = camera ? Uint8Array.from(atob(hash.slice(33).replaceAll("-","+").replaceAll("_","/")+"="),
    c => c.charCodeAt(0)) : crypto.getRandomValues(new Uint8Array(32));
  const key = await crypto.subtle.importKey("raw",raw,"AES-GCM",false,[camera ? "decrypt" : "encrypt"]);
  const link = camera ? undefined : location.origin + "/#" + room + "." + base64(raw);
  const socketURL = (location.protocol === "https:" ? "wss://" : "ws://") + location.host +
    "/pair/" + room + (camera ? "/camera" : "/screen");
  return {camera, key, link, socketURL};
}
