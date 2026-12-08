import Image from "next/image";
import icon from "../app/icon.png";

export default function TokenisttBrand() {
  return <span className="tokenistt-brand">
    <Image src={icon} width={34} height={34} alt="" priority />
    <span>Tokenistt</span>
  </span>;
}
