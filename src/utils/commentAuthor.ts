import type { Comment } from '../types'
import { runtimeConfig } from '../lib/runtimeConfig'

/** The name to show on a comment, or null for none. Local mode has one user,
 * so only an imported comment needs a name there. */
export function commentAuthor(comment: Comment): string | null {
  if (comment.imported) {
    return comment.author ? `Imported comment from ${comment.author}` : 'Imported comment'
  }
  return runtimeConfig().localMode ? null : comment.author
}
