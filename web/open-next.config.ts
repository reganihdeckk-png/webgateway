import { defineCloudflareConfig, type OpenNextConfig } from "@opennextjs/cloudflare";

export default {
  ...defineCloudflareConfig(),
  imageOptimization: { loader: "dummy" },
} satisfies OpenNextConfig;
