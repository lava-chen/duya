import tailwind from "@tailwindcss/postcss";
import { scopeWorkbench } from "./postcss-scope-workbench.mjs";

/** @type {import("postcss-load-config").Config} */
export default { plugins: [tailwind(), scopeWorkbench()] };
