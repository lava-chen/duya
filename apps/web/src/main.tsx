import React, { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { WebWorkbenchRoot } from "./client/workbench-root.js";

const root = document.getElementById("root");
if (!root) throw new Error("Web renderer root element is missing");
createRoot(root).render(<StrictMode><WebWorkbenchRoot /></StrictMode>);
