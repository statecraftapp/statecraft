// Tokens are minted by Convex Auth on this deployment and checked by it. The
// backend discovers the signing keys at `${CONVEX_SITE_URL}/.well-known/...`
// over the PUBLIC site URL, so a team server's container must be able to
// reach its own `site.<domain>` (it can on a normal host, through the reverse
// proxy). Inline keys (`customJwt` with a data: URI) would avoid the trip,
// but they require a `kid` header that Convex Auth does not set.
export default {
  providers: [
    {
      domain: process.env.CONVEX_SITE_URL,
      applicationID: "convex",
    },
  ],
};
