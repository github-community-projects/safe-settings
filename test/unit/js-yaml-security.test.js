describe.each(['@istanbuljs/load-nyc-config', '@yarnpkg/parsers'])('%s YAML merge budget', parent => {
  const yaml = require(require.resolve('js-yaml', { paths: [require.resolve(parent)] }))
  const source = 'arr: &arr [{}, {}, {}]\ntargets:\n  - <<: *arr\n  - <<: *arr\n'

  it('counts empty merge sources toward the total merge budget', () => {
    expect(() => yaml.safeLoad(source, { maxTotalMergeKeys: 5 })).toThrow(/merge/i)
  })

  it('allows empty merge sources within the total merge budget', () => {
    expect(yaml.safeLoad(source, { maxTotalMergeKeys: 6 })).toEqual({
      arr: [{}, {}, {}],
      targets: [{}, {}]
    })
  })
})
