import type { Metadata, Viewport } from "next";
import { Archivo } from "next/font/google";
import { brand } from "@/config/brand";
import { Providers } from "@/components/ui/Providers";
import "./globals.css";

// One family: Archivo, with its width axis doing the work (expanded for headlines, normal for text,
// narrow for small labels) and tabular figures for every number. Addresses use the system mono.
const sans = Archivo({ subsets: ["latin"], axes: ["wdth"], variable: "--font-grotesk", display: "swap" });

export const metadata: Metadata = {
  title: `${brand.name} · ${brand.tagline}`,
  description: brand.description,
  metadataBase: new URL(brand.url),
  openGraph: { title: `${brand.name}: ${brand.tagline}`, description: brand.description, type: "website", images: [{ url: brand.ogImage, width: 1200, height: 630 }] },
  twitter: { card: "summary_large_image", title: `${brand.name}: ${brand.tagline}`, description: brand.description, images: [brand.ogImage] },
  icons: {
    icon: [
      { url: "/favicon.svg", type: "image/svg+xml" },
      { url: "/favicon.ico", sizes: "16x16 32x32 48x48" },
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180" }],
  },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f4f2ed" },
    { media: "(prefers-color-scheme: dark)", color: "#12110f" },
  ],
};

const themeScript = `document.documentElement.classList.add('js');try{var t=localStorage.getItem('theme');if(!t){t=matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}document.documentElement.dataset.theme=t}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={sans.variable} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
