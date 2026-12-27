import { SvgXml } from "react-native-svg";
import artwork from "../../assets/signal/illustrations.json";

export function Artwork({ name, width }: { name: keyof typeof artwork; width: number }) {
  const xml = artwork[name];
  const box = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(xml);
  return <SvgXml xml={xml} accessible={false} width={width} height={box ? width * Number(box[2]) / Number(box[1]) : width} />;
}
