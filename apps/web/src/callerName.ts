/** The name a call came with, if it is one: some operators send the caller's number in its place. */
export const callerName = (name: string | undefined) => (name && /\p{L}/u.test(name) ? name : undefined)
