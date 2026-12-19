import { scannedToken } from "./pair.js";

// Sample only one frame at a time. Keep the MediaStream for alignment and
// transfer so a second camera request isn't needed after the scan.
export function scanInvitation(video, signal) {
  return new Promise((resolve,reject) => {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d",{alpha:false,willReadFrequently:true});
    const reader = new Worker("./scan-worker.js");
    let timer;
    function finish(token) {
      clearTimeout(timer);
      reader.terminate();
      signal.removeEventListener("abort",cancel);
      if (token) resolve(token);
      else reject(Error("Could not scan the code. Open the QR with your phone’s camera app."));
    }
    const cancel = () => finish();
    signal.addEventListener("abort",cancel,{once:true});
    reader.onerror = cancel;
    reader.onmessage = ({data}) => {
      const token = scannedToken(data,location.origin);
      if (token) finish(token);
      else timer = setTimeout(read,140);
    };
    function read() {
      if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
        timer = setTimeout(read,140);
        return;
      }
      try {
        const scale = Math.min(1,1080/Math.max(video.videoWidth,video.videoHeight));
        const width = canvas.width = Math.round(video.videoWidth*scale);
        const height = canvas.height = Math.round(video.videoHeight*scale);
        ctx.drawImage(video,0,0,width,height);
        const frame = ctx.getImageData(0,0,width,height);
        reader.postMessage({data:frame.data,width,height},[frame.data.buffer]);
      } catch { cancel(); }
    }
    read();
  });
}
