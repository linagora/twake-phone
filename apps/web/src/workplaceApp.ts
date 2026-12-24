/**
 * Whether a page at `origin` is the Workplace app that shows TwakePhone (`apps/workplace`). In `apps`, `*` is a part of one
 * name of the host, without a dot: `https://*-phone.example.org`, which a CSP source cannot say. Without a list, any
 * page that `FRAME_ANCESTORS` lets frame the app is one.
 */
export const isWorkplaceApp = (origin: string, apps: string[] | undefined): boolean =>
  !apps ||
  apps.some(app => {
    const name = app.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[a-z0-9-]+')
    return new RegExp(`^${name}$`, 'i').test(origin)
  })
