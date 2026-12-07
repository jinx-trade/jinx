import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "export",
  // A second local dev server (local mode, no sign-in) can build into its own folder.
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  images: { unoptimized: true },
  reactStrictMode: true,
  devIndicators: false,
  transpilePackages: ["@jinx/strategy"],
};

export default nextConfig;
