/**
 * Build the repository search query for a custom property value. A value that
 * contains whitespace is quoted, otherwise it is read as separate search terms.
 */
function propertyQuery (name, value) {
  const term = /\s/.test(value) ? `"${value}"` : value
  return `props.${name}:${term}`
}

module.exports = propertyQuery
