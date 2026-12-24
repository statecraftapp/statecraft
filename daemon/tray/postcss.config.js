// Shadow the root repo's postcss config. The tray UI uses Radix Themes,
// not Tailwind. Without this, Vite walks up the tree, finds the parent
// postcss.config.js, and tries to run Tailwind (which then warns about
// empty content configuration).
export default {
  plugins: {},
}
