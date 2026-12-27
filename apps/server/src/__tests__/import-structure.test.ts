// The tree a third-party export turns into, read from the sample exports before anything is written.
import { describe, it, expect } from 'vitest'
import { prepareImport, type ImportNode, type PreparedImport } from '../import/index.js'
import { zipFixture } from './helpers/import-fixture.js'

/** `Parent > Child` for every page. */
function paths(nodes: readonly ImportNode[], above = ''): string[] {
  return nodes.flatMap((n) => [`${above}${n.title}`, ...paths(n.children, `${above}${n.title} > `)]).sort()
}
const codes = (p: PreparedImport, code: string) => p.extraDegradations.filter((d) => d.code === code).map((d) => d.node).sort()

describe('folders of a vault', () => {
  const vault = () => prepareImport(zipFixture('obsidian-vault'))

  it('each folder is a page holding its notes, and a folder note serves as that page', () => {
    expect(paths(vault().ir.roots)).toEqual([
      'Areas',
      'Areas > Health',
      'Areas > Health > Running log',
      'Home',
      'Notes 日本語',
      'Projects',
      'Projects > Garden',
      'Projects > Garden > Garden plan',
      'Projects > Garden > Home',
      'Recipes',
      'Recipes > Bread recipe',
    ])
  })

  it('names the added pages and the trashed notes in the report', () => {
    const p = vault()
    expect(codes(p, 'folderBecamePage')).toEqual(['Garden', 'Health', 'Projects', 'Recipes'])
    expect(codes(p, 'trashNotImported')).toEqual(['.trash'])
  })
})

describe('folders of a Notion export', () => {
  const notion = () => prepareImport(zipFixture('notion-export'))

  it('a folder named without the id belongs to the page of that name', () => {
    const tree = paths(notion().ir.roots)
    expect(tree).toContain('Team Wiki > Meeting notes')
    expect(tree).toContain('Team Wiki > Handbook > Leave')
  })
})
