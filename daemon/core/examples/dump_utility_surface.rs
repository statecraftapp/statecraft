//! Prints the `@source inline(...)` block the bundler injects, so a real
//! Tailwind build can be run against it without going near a live design
//! system. Usage:
//!
//!   cargo run -p statecraft-sync-core --example dump_utility_surface -- <globals.css>

use statecraft_sync_core::importer::utility_surface;

fn main() {
    let theme_colors = std::env::args()
        .nth(1)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|css| utility_surface::theme_color_names(&css))
        .unwrap_or_default();
    eprintln!("[dump] theme colours harvested: {}", theme_colors.len());
    eprintln!(
        "[dump] total classes: {}",
        utility_surface::expanded_classes(&theme_colors).len()
    );
    print!("{}", utility_surface::source_inline_directives(&theme_colors));
}
