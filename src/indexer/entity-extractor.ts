import Parser from "tree-sitter";
import TypeScript from "tree-sitter-typescript";
import type { EntitySummary } from "../types.js";
import { logger } from "../utils/logger.js";

const parser = new Parser();
parser.setLanguage(TypeScript.typescript as unknown as Parser.Language);

// Node types that indicate ambient/declaration context — skip these
const AMBIENT_PARENTS = new Set(["ambient_declaration", "declare_statement"]);

/**
 * Extracts the first paragraph of a JSDoc comment immediately preceding a node.
 * Returns null if the preceding sibling is not a `/** ... *\/` comment.
 */
function extractJsDocDescription(node: Parser.SyntaxNode, source: string): string | null {
  const prev = node.previousNamedSibling;
  if (!prev || prev.type !== "comment") return null;
  const comment = source.slice(prev.startIndex, prev.endIndex);
  if (!comment.startsWith("/**")) return null;
  const body = comment
    .slice(3, -2)                                // strip /** and */
    .split("\n")
    .map(line => line.replace(/^\s*\*\s?/, ""))  // strip leading * from each line
    .join(" ")
    .trim();
  // Return first paragraph only — stop before any @param/@returns/@tags
  const firstParagraph = (body.split(/\s@/)[0] ?? body).trim();
  return firstParagraph || null;
}

export function extractEntities(source: string, filePath: string): EntitySummary[] {
  const tree = parser.parse(source);
  const root = tree.rootNode;
  const entities: EntitySummary[] = [];

  for (let i = 0; i < root.childCount; i++) {
    let node = root.child(i)!;
    let exported = false;

    // Skip ambient declarations (declare module, declare global, etc.)
    if (AMBIENT_PARENTS.has(node.type)) continue;

    // Capture description from leading JSDoc before any unwrapping.
    // The JSDoc comment is a sibling of the export_statement (or declaration itself).
    const description = extractJsDocDescription(node, source);

    // Unwrap export_statement to get the inner declaration
    if (node.type === "export_statement") {
      exported = true;
      const decl = node.childForFieldName("declaration");
      const clause = node.childForFieldName("source")
        ? null  // re-export: export { x } from './y'
        : node.children.find((c) => c.type === "export_clause");

      // Named re-exports: export { foo, bar } from './baz'
      if (node.childForFieldName("source") && clause) {
        // Skip re-exports with source — they reference external modules
        continue;
      }

      // Local re-exports: export { foo, bar }
      if (clause) {
        for (const spec of clause.children) {
          if (spec.type === "export_specifier") {
            const name = spec.childForFieldName("name")?.text
              ?? spec.childForFieldName("alias")?.text;
            if (name) {
              entities.push({
                name, kind: "export", file: filePath,
                line: spec.startPosition.row + 1,
                signature: null, exported: true, description: null,
              });
            }
          }
        }
        continue;
      }

      // Default export without declaration: export default expr
      if (!decl) {
        // Anonymous default export — skip (no meaningful name)
        continue;
      }
      node = decl;
    }

    switch (node.type) {
      case "function_declaration":
      case "generator_function_declaration": {
        const name = node.childForFieldName("name")?.text;
        if (!name) break;
        const params = node.childForFieldName("parameters")?.text ?? "()";
        const retType = node.childForFieldName("return_type")?.text ?? "";
        const isAsync = source.slice(node.startIndex, node.startIndex + 6) === "async ";
        entities.push({
          name, kind: "function", file: filePath,
          line: node.startPosition.row + 1,
          signature: `${isAsync ? "async " : ""}${name}${params}${retType}`,
          exported, description: description ?? null,
        });
        break;
      }

      case "class_declaration": {
        const name = node.childForFieldName("name")?.text;
        if (!name) break;
        entities.push({
          name, kind: "class", file: filePath,
          line: node.startPosition.row + 1,
          signature: null, exported, description: description ?? null,
        });
        // Extract getters/setters from class body
        const body = node.childForFieldName("body");
        if (body) {
          for (let j = 0; j < body.childCount; j++) {
            const member = body.child(j)!;
            if (member.type === "method_definition") {
              const kind = member.children.find(
                (c) => c.type === "get" || c.type === "set"
              );
              if (kind) {
                const propName = member.childForFieldName("name")?.text;
                if (propName) {
                  const params = member.childForFieldName("parameters")?.text ?? "";
                  const retType = member.childForFieldName("return_type")?.text ?? "";
                  entities.push({
                    name: `${kind.type}_${propName}`,
                    kind: "function", file: filePath,
                    line: member.startPosition.row + 1,
                    signature: `${kind.type} ${propName}${params}${retType}`,
                    exported, description: null,  // getters/setters don't get JSDoc from outer scope
                  });
                }
              }
            }
          }
        }
        break;
      }

      case "interface_declaration": {
        const name = node.childForFieldName("name")?.text;
        if (!name) break;
        const typeParams = node.children.find(
          (c) => c.type === "type_parameters"
        )?.text ?? "";
        entities.push({
          name, kind: "interface", file: filePath,
          line: node.startPosition.row + 1,
          signature: typeParams ? `${name}${typeParams}` : null,
          exported, description: description ?? null,
        });
        break;
      }

      case "type_alias_declaration": {
        const name = node.childForFieldName("name")?.text;
        if (!name) break;
        const typeParams = node.children.find(
          (c) => c.type === "type_parameters"
        )?.text ?? "";
        entities.push({
          name, kind: "type", file: filePath,
          line: node.startPosition.row + 1,
          signature: typeParams ? `${name}${typeParams}` : null,
          exported, description: description ?? null,
        });
        break;
      }

      case "enum_declaration": {
        const name = node.childForFieldName("name")?.text;
        if (!name) break;
        entities.push({
          name, kind: "type", file: filePath,
          line: node.startPosition.row + 1,
          signature: null, exported, description: description ?? null,
        });
        break;
      }

      case "lexical_declaration":
      case "variable_declaration": {
        for (const declarator of node.children) {
          if (declarator.type !== "variable_declarator") continue;
          const name = declarator.childForFieldName("name")?.text;
          if (!name) continue;
          const value = declarator.childForFieldName("value");
          // Arrow functions get a signature
          let signature: string | null = null;
          if (value?.type === "arrow_function") {
            const params = value.childForFieldName("parameters")?.text ?? "()";
            const retType = value.childForFieldName("return_type")?.text ?? "";
            signature = `${name}${params}${retType}`;
          }
          entities.push({
            name, kind: "variable", file: filePath,
            line: declarator.startPosition.row + 1,
            signature, exported, description: description ?? null,
          });
        }
        break;
      }

      // Skip: namespace_declaration, module_declaration, function_signature (overload)
      default:
        break;
    }
  }

  const kindCounts: Record<string, number> = {};
  for (const e of entities) {
    kindCounts[e.kind] = (kindCounts[e.kind] ?? 0) + 1;
  }
  logger.debug("entity-extractor", "extraction complete", {
    file: filePath,
    total_entities: entities.length,
    by_kind: kindCounts,
  });

  return entities;
}
