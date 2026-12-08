// Brand marks for the places code can come from (issue #207).
//
// These existed as one inline `<svg>` in `SignInScreen.tsx` until the import
// forms grew a source picker that needed the same GitHub mark plus a GitLab one.
// Two copies of a logo path is the kind of thing nobody notices has drifted
// until one of them is the wrong shade, so they live here.
//
// GitHub is drawn in `currentColor` — its mark is monochrome by definition, and
// inheriting means it reads correctly in both themes for free. GitLab is drawn
// in its own colours, like the Google "G" already on the sign-in screen: the
// tanuki is only recognisable at 20px because of them.

export function GithubMark({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

// The tanuki, from GitLab's published brand assets. Four paths: the head, the
// two outer flanks, and the two inner flanks — the shading is what makes it
// legible small, so it isn't reducible to a single silhouette path.
//
// **The viewBox is tightened to the artwork, not left at the asset's 0 0 380
// 380.** GitLab ships the mark centred in a box roughly twice its size, so at a
// shared `size` it drew at about half the GitHub mark's — which fills its own
// box edge to edge.
//
// Measured, not eyeballed: the four paths span x 93.97–286.03 and y 97.52–282.50,
// centred on (190, 190). The arcs bulge a couple of units past where the path's
// line segments suggest, so a box drawn from the visible corners clips them.
// This is a 194-square around that centre — the artwork at 99% of it, with the
// aspect ratio preserved so the shorter axis just letterboxes.
export function GitlabMark({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="93 93 194 194"
      aria-hidden="true"
      focusable="false"
    >
      <path
        fill="#E24329"
        d="M282.83 170.73l-.27-.69-26.14-68.22a6.81 6.81 0 00-2.69-3.24 7 7 0 00-8 .43 7 7 0 00-2.32 3.52l-17.65 54h-71.47l-17.65-54a6.86 6.86 0 00-2.32-3.53 7 7 0 00-8-.43 6.87 6.87 0 00-2.69 3.24L97.44 170l-.26.69a48.54 48.54 0 0016.1 56.1l.09.07.24.17 39.82 29.82 19.7 14.91 12 9.06a8.07 8.07 0 009.76 0l12-9.06 19.7-14.91 40.06-30 .1-.08a48.56 48.56 0 0016.08-56.04z"
      />
      <path
        fill="#FC6D26"
        d="M282.83 170.73l-.27-.69a88.3 88.3 0 00-35.15 15.8L190 229.25c19.55 14.79 36.57 27.64 36.57 27.64l40.06-30 .1-.08a48.56 48.56 0 0016.1-56.08z"
      />
      <path
        fill="#FCA326"
        d="M153.43 256.89l19.7 14.91 12 9.06a8.07 8.07 0 009.76 0l12-9.06 19.7-14.91S209.55 244 190 229.25c-19.55 14.75-36.57 27.64-36.57 27.64z"
      />
      <path
        fill="#FC6D26"
        d="M132.58 185.84A88.19 88.19 0 0097.44 170l-.26.69a48.54 48.54 0 0016.1 56.1l.09.07.24.17 39.82 29.82s17-12.85 36.57-27.64z"
      />
    </svg>
  );
}
