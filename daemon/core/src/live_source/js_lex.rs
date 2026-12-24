//! One lexical pass over JS/TS source, shared by everything that has to read
//! an inline manifest source block without parsing it.
//!
//! Two callers, and they were written independently with the same walk and
//! different bugs. `export_shape::has_default_export` blanks comments and
//! string literals so `// export default …` does not count. `bundler::
//! rewrite_relative_specifiers` finds string literals so a `./…` specifier can
//! be re-rooted at the build scratch. The second one had **no comment handling
//! and no escape handling** (issue #293): an apostrophe in a `//` comment —
//! "Vite's", "doesn't" — opened what it believed was a string literal and
//! consumed up to the opening quote of the *next* real specifier. From there
//! the quote pairing was off by one for the rest of the module and every
//! remaining `./…` path was written to the scratch unrewritten. The build then
//! failed with `Could not resolve "./src/components/Alert/index.ts"` and a hint
//! blaming a skipped postinstall, which is the opposite of the cause.
//!
//! So the walk lives here once and both callers read the same spans. A second
//! copy plus a drift check would leave the same class of bug available.
//!
//! **Regex literals are not handled**, deliberately. Telling `/` a regex starts
//! with from `/` a division needs the preceding token, and guessing wrong in the
//! *other* direction — reading a division as a regex — swallows real code, which
//! is the failure this module exists to remove. Measured before deciding: across
//! the 34 real `statecraft.yaml` files on disk (12 real-world, 22 demo), zero
//! inline source block contains a regex literal at all, let alone one carrying a
//! quote. If one ever does, the symptom is #293's exactly.

/// What a span is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpanKind {
    /// `// …` to end of line.
    LineComment,
    /// `/* … */`.
    BlockComment,
    /// A string or template literal. Carries the opening delimiter.
    Literal(char),
}

/// A comment or literal, located in the source it came from.
#[derive(Debug, Clone, Copy)]
pub struct Span {
    pub kind: SpanKind,
    /// Byte offset of the opening delimiter.
    pub start: usize,
    /// Byte offset one past the closing delimiter. Equals `src.len()` when the
    /// span is unterminated.
    pub end: usize,
    /// Byte range of the interior, excluding delimiters.
    pub inner_start: usize,
    pub inner_end: usize,
    /// Whether a closing delimiter was actually seen. An unterminated literal
    /// still yields a span so the caller emits the same bytes it was given.
    pub closed: bool,
}

impl Span {
    /// The interior text, excluding delimiters.
    pub fn inner<'a>(&self, src: &'a str) -> &'a str {
        &src[self.inner_start..self.inner_end]
    }

    /// A string or template literal, as opposed to a comment.
    pub fn is_literal(&self) -> bool {
        matches!(self.kind, SpanKind::Literal(_))
    }
}

/// Every comment and string/template literal in `src`, in source order and
/// non-overlapping. Anything not covered by a returned span is code.
pub fn scan(src: &str) -> Vec<Span> {
    let bytes = src.as_bytes();
    let mut out: Vec<Span> = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        match b {
            b'/' if bytes.get(i + 1) == Some(&b'/') => {
                let inner_start = i + 2;
                let end = src[inner_start..]
                    .find('\n')
                    .map(|p| inner_start + p)
                    .unwrap_or(src.len());
                out.push(Span {
                    kind: SpanKind::LineComment,
                    start: i,
                    end,
                    inner_start,
                    inner_end: end,
                    // A line comment is closed by the newline it stops before,
                    // or by end of input; either way nothing is missing.
                    closed: true,
                });
                i = end;
            }
            b'/' if bytes.get(i + 1) == Some(&b'*') => {
                let inner_start = i + 2;
                match src[inner_start..].find("*/") {
                    Some(p) => {
                        let inner_end = inner_start + p;
                        out.push(Span {
                            kind: SpanKind::BlockComment,
                            start: i,
                            end: inner_end + 2,
                            inner_start,
                            inner_end,
                            closed: true,
                        });
                        i = inner_end + 2;
                    }
                    None => {
                        out.push(Span {
                            kind: SpanKind::BlockComment,
                            start: i,
                            end: src.len(),
                            inner_start,
                            inner_end: src.len(),
                            closed: false,
                        });
                        i = src.len();
                    }
                }
            }
            b'\'' | b'"' | b'`' => {
                let quote = b as char;
                let inner_start = i + 1;
                let mut j = inner_start;
                let mut escaped = false;
                let mut closed = false;
                while j < bytes.len() {
                    let c = bytes[j];
                    if escaped {
                        escaped = false;
                        j += 1;
                        continue;
                    }
                    if c == b'\\' {
                        escaped = true;
                        j += 1;
                        continue;
                    }
                    if c == b as u8 {
                        closed = true;
                        break;
                    }
                    j += 1;
                }
                let inner_end = j.min(src.len());
                out.push(Span {
                    kind: SpanKind::Literal(quote),
                    start: i,
                    end: if closed { inner_end + 1 } else { src.len() },
                    inner_start,
                    inner_end,
                    closed,
                });
                i = if closed { inner_end + 1 } else { src.len() };
            }
            _ => {
                // Advance one whole char so a multi-byte codepoint is never
                // split; the byte offsets above stay on char boundaries.
                i += next_char_len(bytes, i);
            }
        }
    }
    out
}

/// Byte length of the UTF-8 character starting at `i`.
fn next_char_len(bytes: &[u8], i: usize) -> usize {
    match bytes[i] {
        b if b < 0x80 => 1,
        b if b >> 5 == 0b110 => 2,
        b if b >> 4 == 0b1110 => 3,
        b if b >> 3 == 0b11110 => 4,
        // A continuation byte here means the caller handed us a non-boundary
        // offset, which cannot happen from `scan`. Step one byte so the loop
        // still terminates.
        _ => 1,
    }
}

/// Replace every comment and string/template literal with spaces, preserving
/// byte offsets so the caller's slicing stays valid, and keeping newlines so
/// line structure survives.
pub fn strip_comments_and_literals(src: &str) -> String {
    let mut out = String::with_capacity(src.len());
    let mut cursor = 0usize;
    for span in scan(src) {
        out.push_str(&src[cursor..span.start]);
        blank_range(&mut out, &src[span.start..span.end]);
        cursor = span.end;
    }
    out.push_str(&src[cursor..]);
    out
}

/// Write a same-byte-length placeholder for `s`, keeping its newlines.
fn blank_range(out: &mut String, s: &str) {
    for c in s.chars() {
        if c == '\n' {
            out.push('\n');
        } else {
            for _ in 0..c.len_utf8() {
                out.push(' ');
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn literals(src: &str) -> Vec<String> {
        scan(src)
            .into_iter()
            .filter(|s| s.is_literal())
            .map(|s| s.inner(src).to_string())
            .collect()
    }

    #[test]
    fn an_apostrophe_in_a_line_comment_does_not_open_a_literal() {
        // Issue #293's reproduction, verbatim. Before the shared lexer this
        // returned ["s resolver needs this\nimport { a } from ", ";"] and the
        // specifier was never seen.
        let src = "// Vite's resolver needs this\nimport { a } from './src/components/Alert/index.ts';";
        assert_eq!(literals(src), vec!["./src/components/Alert/index.ts"]);
    }

    #[test]
    fn an_apostrophe_in_a_block_comment_does_not_open_a_literal() {
        let src = "/* the repo's own config */\nimport a from './a.ts';";
        assert_eq!(literals(src), vec!["./a.ts"]);
    }

    #[test]
    fn an_escaped_quote_does_not_close_its_literal() {
        let src = r#"const s = 'don\'t'; import a from './a.ts';"#;
        assert_eq!(literals(src), vec![r"don\'t", "./a.ts"]);
    }

    #[test]
    fn a_template_literal_is_one_span() {
        let src = "const s = `it's fine`; import a from './a.ts';";
        assert_eq!(literals(src), vec!["it's fine", "./a.ts"]);
    }

    #[test]
    fn a_quote_inside_the_other_quote_is_not_a_delimiter() {
        let src = r#"const s = "it's"; import a from './a.ts';"#;
        assert_eq!(literals(src), vec!["it's", "./a.ts"]);
    }

    #[test]
    fn an_unterminated_literal_still_yields_a_span_to_end_of_input() {
        let src = "import a from './a.ts";
        let spans = scan(src);
        assert_eq!(spans.len(), 1);
        assert!(!spans[0].closed);
        assert_eq!(spans[0].inner(src), "./a.ts");
        assert_eq!(spans[0].end, src.len());
    }

    #[test]
    fn a_url_in_code_is_not_a_line_comment() {
        // `//` inside a literal must not start a comment.
        let src = r#"const u = "https://example.com/x"; import a from './a.ts';"#;
        assert_eq!(literals(src), vec!["https://example.com/x", "./a.ts"]);
    }

    #[test]
    fn stripping_preserves_byte_offsets_and_newlines() {
        let src = "// c\nimport a from './a.ts';\n";
        let stripped = strip_comments_and_literals(src);
        assert_eq!(stripped.len(), src.len());
        assert_eq!(stripped.lines().count(), src.lines().count());
        assert!(!stripped.contains("./a.ts"));
        assert!(stripped.contains("import a from"));
    }

    #[test]
    fn multibyte_source_keeps_its_offsets() {
        let src = "// é ünïcode\nimport a from './a.ts';";
        assert_eq!(literals(src), vec!["./a.ts"]);
        assert_eq!(strip_comments_and_literals(src).len(), src.len());
    }
}
