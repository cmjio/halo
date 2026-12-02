// Library entry point.
export * from "./parser/index.js";
export * from "./runtime/runtime.js";
export * from "./runtime/adapter.js";
export * from "./runtime/router.js";
export { SqliteTelemetry, toTelemetryRow, type TelemetryRow } from "./runtime/telemetry.js";
export { SIGNATURE_HEADER, signBody, verifySignature } from "./runtime/signing.js";
export { FileBlobStore, MediaBytes, MemoryBlobStore, isMediaRef, mediaLabel, type BlobStore, type MediaRef } from "./runtime/media.js";
export { LocalVectorStore, embed } from "./runtime/vectors.js";
export { LocalIndex, type IndexRecipe } from "./runtime/retrieval/index-store.js";
export { chunkText, type ChunkOptions } from "./runtime/retrieval/chunk.js";
export { fuse, pack, rescore } from "./runtime/retrieval/fusion.js";
export { toPassage, type Passage } from "./runtime/retrieval/passage.js";
export { findSteps, readSteps, stateAt, stepsPathFor, type Step, type StepState } from "./runtime/history.js";

import { parse } from "./parser/index.js";
import { validate, type Diagnostic, type ValidateOptions } from "./parser/validate.js";
import type { ParseResult } from "./parser/types.js";

/** Parse and validate in one step. `ok` is false on syntax errors or validation errors. */
export function compile(source: string, options?: ValidateOptions): { ast: ParseResult; diagnostics: Diagnostic[]; ok: boolean } {
  const ast = parse(source);
  if (ast.errors.length) {
    return { ast, diagnostics: ast.errors.map((message) => ({ severity: "error", message })), ok: false };
  }
  if (ast.uses?.length) {
    // One file on its own: its `use` lines have nothing to find, and say so.
    const linked = link("main.halo", { readFile: () => undefined, source });
    const diagnostics = checkLinked(linked, options);
    return { ast: linked.program, diagnostics, ok: !diagnostics.some((d) => d.severity === "error") };
  }
  const diagnostics = validate(ast, options);
  return { ast, diagnostics, ok: !diagnostics.some((d) => d.severity === "error") };
}

// Linking: `use` across files and packages.
export { link, checkLinked, entryPipelines, analyzePackage, displayName, displayText, isQualified, type LinkOptions, type LinkedProgram, type LinkDiagnostic, type LinkedFile, type PackageAnalysis } from "./linker/index.js";
import { link, checkLinked } from "./linker/index.js";

// Built-in agent presets and skills.
export { AGENT_PRESETS, PRESET_NAMES, applyPreset, findPreset, type AgentPreset } from "./runtime/presets.js";
export { BUILTIN_SKILLS, findSkill, loadSkillDir, parseSkill, skillCatalog, type Skill } from "./runtime/skills.js";
