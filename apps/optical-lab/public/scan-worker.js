// This worker exists only while looking for the next invitation.
importScripts("./jsqr.js");
self.onmessage = ({data:{data,width,height}}) => {
  const code = self.jsQR(data,width,height,{inversionAttempts:"dontInvert"});
  self.postMessage(code?.data ?? "");
};
