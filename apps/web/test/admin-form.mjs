const add = page => page.getByRole('button', { name: /^(Ajouter|Add)$/ })

/** Opens the form of a new item on a page of the administration, unless it is open already (a refused one stays). */
export const openForm = async page => {
  await add(page).or(page.getByRole('button', { name: /^(Annuler|Cancel)$/ })).waitFor()
  if (await add(page).isVisible()) await add(page).click()
}

/** Once saved, the form closes. */
export const formClosed = page => add(page).waitFor()
