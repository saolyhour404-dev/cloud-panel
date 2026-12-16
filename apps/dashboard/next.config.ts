import type { NextConfig } from "next";

const apiTarget = process.env.API_INTERNAL_URL || "http://127.0.0.1:8000";

const nextConfig: NextConfig = {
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
