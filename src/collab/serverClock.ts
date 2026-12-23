// The server's clock. Edit times from different computers are compared, so each
// one is corrected by how far this computer's clock differs from the server's.

let ahead = 0

/** The server said its time was `serverTime`, in reply to a message sent at `sentAt`. */
export function setServerTime(serverTime: number, sentAt: number): void {
  ahead = serverTime - (sentAt + Date.now()) / 2
}

/** The time now on the server's clock, as near as this computer can tell. */
export const serverNow = (): number => Math.round(Date.now() + ahead)
