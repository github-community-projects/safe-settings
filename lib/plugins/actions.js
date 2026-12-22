const ErrorStash = require('./errorStash')
const NopCommand = require('../nopcommand')

const version = {
  'X-GitHub-Api-Version': '2026-03-10'
}

const coreFields = ['enabled', 'allowed_actions', 'sha_pinning_required']
const selectedFields = ['github_owned_allowed', 'verified_allowed', 'allowed_actions_patterns']
const workflowFields = ['default_workflow_permissions', 'can_approve_pull_request_reviews']
const accessFields = ['access_level']
const configFields = [...coreFields, ...selectedFields, ...workflowFields, ...accessFields]

module.exports = class Actions extends ErrorStash {
  constructor (nop, github, repo, entries, log, errors) {
    super(errors)
    this.nop = nop
    this.github = github
    this.repo = repo
    this.entries = entries && !Array.isArray(entries) ? structuredClone(entries) : {}
    this.log = log
    this.hasChanges = false
  }

  params () {
    return {
      owner: this.repo.owner,
      repo: this.repo.repo,
      headers: version
    }
  }

  async request (method, route, body = {}) {
    return this.github.request(`${method} ${route}`, Object.assign(this.params(), body))
  }

  async readCore () {
    const { data } = await this.request('GET', '/repos/{owner}/{repo}/actions/permissions')
    return this.pick(data, coreFields)
  }

  async readSelectedActions () {
    const { data } = await this.request('GET', '/repos/{owner}/{repo}/actions/permissions/selected-actions')
    const selected = this.pick(data, ['github_owned_allowed', 'verified_allowed'])
    if (data.patterns_allowed !== undefined) selected.allowed_actions_patterns = data.patterns_allowed
    return selected
  }

  async readWorkflowPermissions () {
    const { data } = await this.request('GET', '/repos/{owner}/{repo}/actions/permissions/workflow')
    return this.pick(data, workflowFields)
  }

  async readAccessLevel () {
    const { data } = await this.request('GET', '/repos/{owner}/{repo}/actions/permissions/access')
    return this.pick(data, accessFields)
  }

  // Return only safe-settings fields; the API responses also contain URLs and
  // other metadata that are not part of the managed configuration.
  pick (data, fields) {
    return fields.reduce((result, field) => {
      if (data && data[field] !== undefined) result[field] = data[field]
      return result
    }, {})
  }

  async find () {
    const current = await this.readCore()
    if (current.allowed_actions === 'selected') {
      Object.assign(current, await this.readSelectedActions())
    }
    Object.assign(current, await this.readWorkflowPermissions())
    try {
      Object.assign(current, await this.readAccessLevel())
    } catch (e) {
      if (e.status !== 404) throw e
      this.log.warn(`Workflow access level is not available for ${this.repo.owner}/${this.repo.repo}`)
    }
    return current
  }

  async findConfigured () {
    const current = {}
    const hasCore = coreFields.some(field => this.hasConfigured(field))
    const hasSelected = selectedFields.some(field => this.hasConfigured(field))

    if (hasCore || hasSelected) Object.assign(current, await this.readCore())
    if (hasSelected && current.allowed_actions === 'selected') {
      Object.assign(current, await this.readSelectedActions())
    }
    if (workflowFields.some(field => this.hasConfigured(field))) {
      Object.assign(current, await this.readWorkflowPermissions())
    }
    if (this.hasConfigured('access_level')) {
      Object.assign(current, await this.readAccessLevel())
    }
    return current
  }

  hasConfigured (field) {
    return Object.prototype.hasOwnProperty.call(this.entries, field)
  }

  equal (field, left, right) {
    if (field !== 'allowed_actions_patterns') return left === right
    if (!Array.isArray(left) || !Array.isArray(right)) return left === right
    if (left.length !== right.length) return false
    const sortedLeft = [...left].sort()
    const sortedRight = [...right].sort()
    return sortedLeft.every((value, index) => value === sortedRight[index])
  }

  hasGroupChanges (existing, fields) {
    return fields.some(field => this.hasConfigured(field) &&
      !this.equal(field, existing[field], this.entries[field]))
  }

  endpoint (route, body) {
    return this.github.request.endpoint(`PUT ${route}`, Object.assign(this.params(), body))
  }

  apiBody (existing, fields, apiFieldMap = {}) {
    const body = {}
    for (const field of fields) {
      const apiField = apiFieldMap[field] || field
      const value = this.hasConfigured(field) ? this.entries[field] : existing[field]
      if (value !== undefined) body[apiField] = value
    }
    return body
  }

  async sync () {
    this.hasChanges = false
    if (Object.keys(this.entries).length === 0) return

    try {
      const unknownFields = Object.keys(this.entries).filter(field => !configFields.includes(field))
      if (unknownFields.length) throw new Error(`Unknown Actions setting(s): ${unknownFields.join(', ')}`)

      const existing = await this.findConfigured()
      const hasSelected = selectedFields.some(field => this.hasConfigured(field))
      if (hasSelected &&
          ((this.hasConfigured('allowed_actions') && this.entries.allowed_actions !== 'selected') ||
           (!this.hasConfigured('allowed_actions') && existing.allowed_actions !== 'selected'))) {
        throw new Error('github_owned_allowed, verified_allowed, and allowed_actions_patterns require allowed_actions: selected')
      }

      const coreChanged = this.hasGroupChanges(existing, coreFields)
      const selectedChanged = hasSelected && this.hasGroupChanges(existing, selectedFields)
      const workflowChanged = this.hasGroupChanges(existing, workflowFields)
      const accessChanged = this.hasGroupChanges(existing, accessFields)
      if (!coreChanged && !selectedChanged && !workflowChanged && !accessChanged) {
        this.log.debug(`There are no Actions permission changes for ${this.repo.owner}/${this.repo.repo}`)
        return
      }

      this.hasChanges = true
      if (!this.nop) {
        this.log.info(`Applying Actions permissions to ${this.repo.owner}/${this.repo.repo}`)
      }
      const requests = []
      const coreRoute = '/repos/{owner}/{repo}/actions/permissions'
      const selectedRoute = '/repos/{owner}/{repo}/actions/permissions/selected-actions'
      const workflowRoute = '/repos/{owner}/{repo}/actions/permissions/workflow'
      const accessRoute = '/repos/{owner}/{repo}/actions/permissions/access'

      if (coreChanged) {
        const body = this.apiBody(existing, coreFields)
        if (this.nop) {
          requests.push(new NopCommand(this.constructor.name, this.repo, this.endpoint(coreRoute, body), 'Update Actions permissions'))
        } else {
          await this.request('PUT', coreRoute, body)
        }
      }

      if (selectedChanged) {
        // A newly selected policy has no readable selected-actions state until
        // the core policy update above has taken effect.
        const selected = existing.allowed_actions === 'selected'
          ? existing
          : (this.nop ? existing : await this.readSelectedActions())
        const body = this.apiBody(selected, selectedFields, { allowed_actions_patterns: 'patterns_allowed' })
        if (this.nop) {
          requests.push(new NopCommand(this.constructor.name, this.repo, this.endpoint(selectedRoute, body), 'Update selected Actions'))
        } else {
          await this.request('PUT', selectedRoute, body)
        }
      }

      if (workflowChanged) {
        const body = this.apiBody(existing, workflowFields)
        if (this.nop) {
          requests.push(new NopCommand(this.constructor.name, this.repo, this.endpoint(workflowRoute, body), 'Update workflow permissions'))
        } else {
          await this.request('PUT', workflowRoute, body)
        }
      }

      if (accessChanged) {
        const body = this.apiBody(existing, accessFields)
        if (this.nop) {
          requests.push(new NopCommand(this.constructor.name, this.repo, this.endpoint(accessRoute, body), 'Update workflow access'))
        } else {
          await this.request('PUT', accessRoute, body)
        }
      }

      return this.nop ? requests : undefined
    } catch (e) {
      if (this.nop && e.status === 404) {
        this.log.debug(`Skipping Actions permissions for missing repo ${this.repo.owner}/${this.repo.repo}`)
        return []
      }
      this.logError(`Error syncing Actions permissions for ${this.repo.owner}/${this.repo.repo}: ${e.message || e}`)
      if (this.nop) {
        return [new NopCommand(this.constructor.name, this.repo, null, `error syncing Actions permissions: ${e.message || e}`, 'ERROR')]
      }
      throw e
    }
  }
}
