import albert from "../styles/fonts/albertsans-OFL.txt?raw";
import commissioner from "../styles/fonts/commissioner-OFL.txt?raw";
import spline from "../styles/fonts/splinesansmono-OFL.txt?raw";

export function FontNotices() {
  return <details className="font-notices">
    <summary>Font licenses</summary>
    {[albert, commissioner, spline].map(notice => <p key={notice}>{notice}</p>)}
  </details>;
}
