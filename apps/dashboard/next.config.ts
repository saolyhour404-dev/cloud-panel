import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const apiTarget = process.env.API_INTERNAL_URL || "http://127.0.0.1:8000";
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const nextConfig: NextConfig = {
  // Produce a self-contained server bundle for the Docker runtime image so it does
  // not need to copy the full workspace node_modules (which includes dev tooling
  // and Next.js source maps and can exhaust small VPS disks during image export).
  output: "standalone",
  outputFileTracingRoot: repoRoot,
  reactStrictMode: true,
  transpilePackages: ["@cloud-panel/shared", "@cloud-panel/types"],
  experimental: {
    proxyTimeout: 600_000,
    proxyClientMaxBodySize: "520mb",
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async rewrites() {
    return [
      {
        source: "/join/:token",
        destination: `${apiTarget}/api/nodes/join/:token`,
      },
      {
        source: "/install-node.sh",
        destination: `${apiTarget}/api/nodes/install.sh`,
      },
      {
        source: "/install-agent.sh",
        destination: `${apiTarget}/api/nodes/install.sh`,
      },
      {
        source: "/api/nodes/:path*",
        destination: `${apiTarget}/api/nodes/:path*`,
      },
      {
        source: "/backend/:path*",
        destination: `${apiTarget}/:path*`,
      },
    ];
  },
};

export default nextConfig;
