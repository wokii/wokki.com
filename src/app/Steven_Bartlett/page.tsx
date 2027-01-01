import type { Metadata } from "next";
import StevenBartlettHome from "./steven-bartlett-home";
import "./steven-bartlett.css";

export const metadata: Metadata = {
  title: "Steven Bartlett",
  description: "Record a voice note or drop files.",
  robots: { index: false, follow: false },
};

export default function StevenBartlettPage() {
  return <StevenBartlettHome />;
}
