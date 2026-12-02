//! Exports the canonical `protocol/v1/schema.json` and TypeScript `ts-rs`
//! bindings for `@duya/protocol`.

use std::path::PathBuf;

use kernel_protocol::ProtocolSchemaBundle;
use schemars::schema_for;
use ts_rs::TS;

fn main() {
    let schema = schema_for!(ProtocolSchemaBundle);
    let json = serde_json::to_string_pretty(&schema).expect("serialize schema");
    let out_path = std::env::args()
        .nth(1)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("protocol/v1/schema.json"));
    if let Some(parent) = out_path.parent() {
        std::fs::create_dir_all(parent).expect("create schema dir");
    }
    std::fs::write(&out_path, format!("{json}\n")).expect("write schema.json");
    println!("wrote {}", out_path.display());

    // Keep `@duya/protocol` schema.json and TypeScript bindings in sync.
    let ts_pkg_dir = PathBuf::from("sdks/typescript/packages/protocol");
    if ts_pkg_dir.exists() {
        let ts_schema = ts_pkg_dir.join("schema.json");
        std::fs::write(&ts_schema, format!("{json}\n")).expect("write @duya/protocol schema.json");
        let gen_dir = ts_pkg_dir.join("generated");
        std::fs::create_dir_all(&gen_dir).expect("create generated dir");
        ProtocolSchemaBundle::export_all_to(&gen_dir).expect("export ts-rs bindings");
        append_js_extensions(&gen_dir);
        println!("exported TypeScript bindings to {}", gen_dir.display());
    }
}

/// Ensures generated ESM relative `from "./..."` / `from "../..."` specifiers
/// carry `.js` extensions so downstream `moduleResolution: "NodeNext"` packages
/// can import `@duya/protocol` without TS2835 errors.
fn append_js_extensions(dir: &std::path::Path) {
    let entries = std::fs::read_dir(dir).expect("read generated dir");
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            append_js_extensions(&path);
            continue;
        }
        if path.extension().and_then(|s| s.to_str()) != Some("ts") {
            continue;
        }
        let content = std::fs::read_to_string(&path).expect("read generated ts");
        let mut updated = String::with_capacity(content.len() + 64);
        let mut changed = false;
        for line in content.split_inclusive('\n') {
            if let Some(rewritten) = rewrite_import_line(line) {
                updated.push_str(&rewritten);
                changed = true;
            } else {
                updated.push_str(line);
            }
        }
        if changed {
            std::fs::write(&path, updated).expect("write generated ts");
        }
    }
}

fn rewrite_import_line(line: &str) -> Option<String> {
    let marker = "from \"";
    let idx = line.find(marker)?;
    let start = idx + marker.len();
    let rest = &line[start..];
    let end_rel = rest.find('"')?;
    let spec = &rest[..end_rel];
    if (!spec.starts_with("./") && !spec.starts_with("../")) || spec.ends_with(".js") {
        return None;
    }
    let mut out = String::with_capacity(line.len() + 3);
    out.push_str(&line[..start + end_rel]);
    out.push_str(".js");
    out.push_str(&rest[end_rel..]);
    Some(out)
}
