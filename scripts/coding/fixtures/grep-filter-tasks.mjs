// Diagnostic queries are fixed across arms. Patterns express the task's known
// component boundary, never the exact gold filename. Gold paths and snippets
// are checked by Read instead of counting a coincidental file-name hit.
export const CASES = [
  {
    id:"model-command-wire",
    question:"Where is the model selection command name defined?",
    path:"/workspace",
    query:"select-model",
    glob:"agents/coding/src/**/*.ts",
    gold:"agents/coding/src/wire/commands.ts",
    evidence:"CODING_SELECT_MODEL_COMMAND",
  },
  {
    id:"child-spawn-runtime-handoff",
    question:"Where does the Coding runtime hand an attenuated spawn to Kernel?",
    path:"/workspace",
    query:"spawnAttenuated",
    glob:"agents/coding/src/engine/runtime/**/*.ts",
    gold:"agents/coding/src/engine/runtime/shell.ts",
    evidence:"async spawnAttenuated",
  },
  {
    id:"read-page-wire",
    question:"Where does the Coding Read tool put the text pagination options on the wire?",
    path:"/workspace",
    query:"text_page",
    glob:"agents/coding/src/engine/tools/**/*.ts",
    gold:"agents/coding/src/engine/tools/read.ts",
    evidence:"path, text_page:",
  },
  {
    id:"already-narrow-control",
    question:"Find the text pagination call when the tools folder is already known.",
    path:"/workspace/agents/coding/src/engine/tools",
    query:"path, text_page:",
    glob:"*.ts",
    gold:"agents/coding/src/engine/tools/read.ts",
    evidence:"path, text_page:",
  },
];
