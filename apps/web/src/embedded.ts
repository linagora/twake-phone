/**
 * TwakePhone in the frame of a page that `FRAME_ANCESTORS` allows. The identity provider refuses to be framed, so a framed
 * page signs in in a popup.
 */
export const isFramed = (win: Window = window): boolean => {
  try {
    return win.self !== win.top
  } catch {
    // A cross-origin top that cannot even be compared: framed.
    return true
  }
}
