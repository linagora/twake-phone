/** Where the window is, from the bottom right corner of the page: it grows upwards and to the left. */
export interface Corner {
  right: number
  bottom: number
}

export interface Size {
  width: number
  height: number
}

export const START: Corner = { right: 24, bottom: 24 }

const within = (value: number, max: number) => Math.min(Math.max(value, 0), Math.max(max, 0))

/** The nearest corner that keeps the whole window on screen; its top left stays there when it is larger. */
export const fit = (corner: Corner, window: Size, viewport: Size): Corner => ({
  right: within(corner.right, viewport.width - window.width),
  bottom: within(corner.bottom, viewport.height - window.height)
})

export const parseCorner = (text: string | null): Corner | null => {
  if (!text) return null
  try {
    const value = JSON.parse(text) as Partial<Corner> | null
    return Number.isFinite(value?.right) && Number.isFinite(value?.bottom) ? { right: value!.right!, bottom: value!.bottom! } : null
  } catch {
    return null
  }
}
