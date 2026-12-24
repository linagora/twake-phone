/** A browser that asks for the permission, or whose microphone another app holds, answers late or never. */
export const MICROPHONE_WAIT_MS = 4_000

/** The call being placed; `tell` runs when it still waits for the microphone after MICROPHONE_WAIT_MS. */
export const tellIfWaiting = async <T>(placing: Promise<T>, tell: () => void): Promise<T> => {
  const timer = setTimeout(tell, MICROPHONE_WAIT_MS)
  try {
    return await placing
  } finally {
    clearTimeout(timer)
  }
}
