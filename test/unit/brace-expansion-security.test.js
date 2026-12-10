const { expand } = require('brace-expansion')
const expandLegacy = require(require.resolve('brace-expansion', { paths: [require.resolve('eslint')] }))
const Glob = require('../../lib/glob')

describe('nested brace expansion', () => {
  const patterns = [
    '{'.repeat(3200) + 'a,b' + '}'.repeat(3200),
    '{a,'.repeat(4000) + 'z' + '}'.repeat(4000)
  ]

  it.each([['current', expand], ['legacy', expandLegacy]])('%s handles deeply nested groups', (version, expandBraces) => {
    for (const pattern of patterns) {
      expect(() => expandBraces(pattern)).not.toThrow()
    }
    expect(expandBraces('repo-{one,two}')).toEqual(['repo-one', 'repo-two'])
  })

  it('handles deeply nested patterns through the application glob wrapper', () => {
    for (const pattern of patterns) {
      expect(() => new Glob(pattern).test('repo')).not.toThrow()
    }
    expect(new Glob('repo-{one,two}').test('repo-one')).toBe(true)
    expect(new Glob('repo-{one,two}').test('repo-three')).toBe(false)
  })
})
