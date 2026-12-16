import { createHash } from "node:crypto";
import { documentLimit, materialPath, validMaterialContent } from "../project-material.js";
import type { Project } from "./project-store.js";

export type ProjectDocument = { path: string; content: string; origin?: "user" };

/** Project documents are actor records, never workspace paths. Client imports are create-only. */
export function storeProjectDocument(project: Project, doc: ProjectDocument) {
  const previous = project.documents.find(item => item.path === doc.path);
  if (previous && (previous.origin === "user" || doc.origin === "user")) {
    throw new Error("Project input already exists. Choose a new document name.");
  }
  if (!previous && doc.origin !== "user" && doc.path.startsWith("inputs/")) {
    throw new Error("The inputs/ folder is reserved for user materials.");
  }
  if (!previous && project.documents.length >= documentLimit) throw new Error("Project document limit reached");
  const { path, content } = doc;
  project.documents = [...project.documents.filter(item => item.path !== path), doc];
  project.documentIndex = [
    ...(project.documentIndex ?? []).filter(item => item.path !== path),
    { path, bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex").slice(0, 16) },
  ];
  return doc;
}

export function addProjectMaterial(project: Project, payload: Record<string, unknown>) {
  const path = typeof payload.title === "string" && materialPath(payload.title);
  if (!path || !validMaterialContent(payload.content)) throw new Error("Invalid project input title or text.");
  return storeProjectDocument(project, { path, content: payload.content, origin: "user" });
}
