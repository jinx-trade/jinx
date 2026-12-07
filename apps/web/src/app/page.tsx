import { Nav } from "@/components/landing/Nav";
import { Hero } from "@/components/landing/Hero";
import { Venues } from "@/components/landing/Venues";
import { Method } from "@/components/landing/Method";
import { Markets } from "@/components/landing/Markets";
import { Examples } from "@/components/landing/Examples";
import { Safety } from "@/components/landing/Safety";
import { FAQ } from "@/components/landing/FAQ";
import { Closing } from "@/components/landing/Closing";
import { Footer } from "@/components/landing/Footer";

export default function Page() {
  return (
    <>
      <Nav />
      <main>
        <Hero />
        <Venues />
        <Method />
        <Markets />
        <Examples />
        <Safety />
        <FAQ />
        <Closing />
      </main>
      <Footer />
    </>
  );
}
