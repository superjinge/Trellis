import { gitignoreTemplate } from "../templates/trellis/index.js";

/** Add missing bundled ignore rules without changing user rules or negations. */
export function mergeTrellisGitignore(
  existingContent: string,
  templateContent: string = gitignoreTemplate,
): string {
  const bom = existingContent.startsWith("\uFEFF") ? "\uFEFF" : "";
  const existingRules = existingContent.slice(bom.length);
  const existingLines = new Set(existingRules.split(/\r?\n/));
  const hasUserNegations = [...existingLines].some((rule) =>
    rule.startsWith("!"),
  );
  const directoryContentsRule = (line: string): string =>
    `${line.slice(0, -1).includes("/") ? "" : "**/"}${line}**`;
  const missingPatterns = templateContent
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.length > 0 &&
        !line.startsWith("#") &&
        !line.startsWith("!") &&
        !existingLines.has(line) &&
        !(line.endsWith("/") && existingLines.has(directoryContentsRule(line))),
    )
    .flatMap((line) => {
      if (line.endsWith("/") && hasUserNegations) {
        // Ignore contents while keeping directories traversable: Git cannot
        // honor a descendant negation when its parent directory is excluded.
        // This also permits basename/glob exceptions, without guessing which
        // directories their patterns will match.
        const contentsRule = directoryContentsRule(line);
        return [contentsRule, `!${contentsRule}/`];
      }
      return [line];
    });
  if (missingPatterns.length === 0) return existingContent;
  const newline = existingRules.includes("\r\n") ? "\r\n" : "\n";
  // User negations remain later in the file, so their precedence is preserved.
  return `${bom}# Trellis local state ignore rules${newline}${missingPatterns.join(newline)}${newline}${newline}${existingRules}`;
}
