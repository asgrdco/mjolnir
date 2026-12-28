import asgardSite from "@asgrd/site";
import { defineConfig } from "astro/config";
export default defineConfig({
  integrations: [asgardSite()],
});
