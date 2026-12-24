import { describe, expect, it } from 'vitest'
import { fit, parseCorner } from './corner.js'

const window = { width: 360, height: 400 }
const viewport = { width: 1000, height: 800 }

describe('the place of the call window', () => {
  it('stays where it is put when it fits', () => {
    expect(fit({ right: 100, bottom: 50 }, window, viewport)).toEqual({ right: 100, bottom: 50 })
  })

  it('never leaves the screen, whichever way it is dragged', () => {
    expect(fit({ right: -40, bottom: -1 }, window, viewport)).toEqual({ right: 0, bottom: 0 })
    expect(fit({ right: 5000, bottom: 5000 }, window, viewport)).toEqual({ right: 640, bottom: 400 })
  })

  it('goes to the corner of a screen smaller than itself', () => {
    expect(fit({ right: 30, bottom: 30 }, window, { width: 300, height: 300 })).toEqual({ right: 0, bottom: 0 })
  })

  it('reads the place kept in the browser, and nothing else', () => {
    expect(parseCorner('{"right":12,"bottom":8}')).toEqual({ right: 12, bottom: 8 })
    for (const text of [null, '', 'null', 'x', '[]', '{"right":"12","bottom":8}', '{"right":12}']) expect(parseCorner(text)).toBeNull()
  })
})
