/* eslint-disable camelcase */
const Diffable = require('./diffable')
const NopCommand = require('../nopcommand')

const BUILT_IN_ROLES = ['admin', 'maintain', 'write', 'push', 'triage', 'read', 'pull']

function isCustomRole (roleName) {
  return typeof roleName === 'string' && roleName !== '' && !BUILT_IN_ROLES.includes(roleName.toLowerCase())
}

module.exports = class Collaborators extends Diffable {
  constructor (...args) {
    super(...args)

    if (this.entries) {
      // Force all usernames to lowercase to avoid comparison issues.
      this.entries.forEach(collaborator => {
        collaborator.username = collaborator.username.toLowerCase()
      })
    }
  }

  find () {
    // https://docs.github.com/en/rest/collaborators/collaborators?apiVersion=2026-03-10
    // 'outside' means all outside collaborators of an organization-owned repository.
    // 'direct' means all collaborators with permissions to an organization-owned repository, regardless of organization membership status. (includes outside collaborators)
    // 'all' means all collaborators the authenticated user can see.
    // We are using 'direct' to avoid double listing users outside collaborators and team members.
    // Roles granted by the repo's teams, only needed when a custom role is configured (see resolveOverrides).
    // null means unknown, either not needed or the listing failed.
    this.teamRoles = null
    const teamRoles = (this.entries || []).some(entry => isCustomRole(entry.permission))
      ? this.github.paginate(this.github.rest.repos.listTeams, { owner: this.repo.owner, repo: this.repo.repo, per_page: 100 })
        .then(teams => { this.teamRoles = new Set(teams.flatMap(team => [team.role_name, team.permission]).filter(role => typeof role === 'string').map(role => role.toLowerCase())) })
        .catch(e => { this.log.debug(`Could not list teams of ${this.repo.owner}/${this.repo.repo}; custom collaborator roles will be re-applied: ${e}`) })
      : Promise.resolve()
    return Promise.all([this.github.rest.repos.listCollaborators({ repo: this.repo.repo, owner: this.repo.owner, affiliation: 'direct' }),
      this.github.rest.repos.listInvitations({ repo: this.repo.repo, owner: this.repo.owner }), teamRoles])
      .then(res => {
        const mapCollaborator = user => {
          return {
            // Force all usernames to lowercase to avoid comparison issues.
            username: user.login.toLowerCase(),
            pendinginvite: false,
            // The effective role, which can come from a team. Only used by resolveOverrides.
            role_name: user.role_name,
            // Order matters: higher roles also set the flags of the lower ones.
            permission: (user.permissions.admin && 'admin') ||
            (user.permissions.maintain && 'maintain') ||
            (user.permissions.push && 'push') ||
            (user.permissions.triage && 'triage') ||
            (user.permissions.pull && 'pull')
          }
        }

        const results1 = (res[0].data || []).map(mapCollaborator)
        const results2 = (res[1].data || []).map(invite => {
          return {
          // Force all usernames to lowercase to avoid comparison issues.
            username: invite.invitee.login.toLowerCase(),
            pendinginvite: true,
            invitation_id: invite.id,
            permission: (invite.permissions === 'admin' && 'admin') ||
            (invite.permissions === 'maintain' && 'maintain') ||
            (invite.permissions === 'write' && 'push') ||
            (invite.permissions === 'triage' && 'triage') ||
            (invite.permissions === 'read' && 'pull')
          }
        })
        return results1.concat(results2)
      })
      .catch(e => {
        this.logError(e)
        return []
      })
  }

  // A custom repository role never shows in the permission flags, which reduce it to its base
  // role, so a configured custom role would be re-applied on every sync. When the collaborator's
  // role_name already is the configured custom role, treat it as unchanged. role_name is the
  // highest role from any source, so it is only trusted when no team on the repo grants that
  // role; otherwise the direct grant may be missing and the update stays.
  resolveOverrides (existingRecords, entries) {
    for (const attrs of entries) {
      if (!isCustomRole(attrs.permission)) continue
      if (!this.teamRoles || this.teamRoles.has(attrs.permission.toLowerCase())) continue
      const existing = existingRecords.find(record => this.comparator(record, attrs))
      if (existing && !existing.pendinginvite && existing.role_name === attrs.permission) existing.permission = attrs.permission
    }
    for (const record of existingRecords) delete record.role_name
    return entries
  }

  comparator (existing, attrs) {
    return existing.username === attrs.username
  }

  changed (existing, attrs) {
    return existing.permission !== attrs.permission
  }

  update (existing, attrs) {
    if (existing.pendinginvite) {
      return this.updateInvite(existing.invitation_id, attrs.permission)
    } else {
      return this.add(attrs)
    }
  }

  add (attrs) {
    const data = Object.assign({}, attrs, this.repo)
    if (this.nop) {
      return Promise.resolve([
        new NopCommand(this.constructor.name, this.repo, this.github.rest.repos.addCollaborator.endpoint(data), 'Add Collaborators')
      ])
    }
    return this.github.rest.repos.addCollaborator(data)
  }

  updateInvite (invitation_id, permissions) {
    const data = Object.assign({
      invitation_id,
      permissions: (permissions === 'admin' && 'admin') ||
      (permissions === 'maintain' && 'maintain') ||
      (permissions === 'push' && 'write') ||
      (permissions === 'triage' && 'triage') ||
      (permissions === 'pull' && 'read')
    }, this.repo)
    if (this.nop) {
      return Promise.resolve([
        new NopCommand(this.constructor.name, this.repo, this.github.rest.repos.updateInvitation.endpoint(data), 'Update Invitation')
      ])
    }
    return this.github.rest.repos.updateInvitation(data)
  }

  remove (existing) {
    if (existing.pendinginvite) {
      const data = Object.assign({ invitation_id: existing.invitation_id }, this.repo)
      if (this.nop) {
        return Promise.resolve([
          new NopCommand(this.constructor.name, this.repo, this.github.rest.repos.deleteInvitation.endpoint(data),
            'Delete Invitation')
        ])
      }
      return this.github.rest.repos.deleteInvitation(data)
    } else {
      const data = Object.assign({ username: existing.username }, this.repo)
      if (this.nop) {
        return Promise.resolve([
          new NopCommand(this.constructor.name, this.repo, this.github.rest.repos.removeCollaborator.endpoint(data),
            'Remove Collaborator')
        ])
      }
      return this.github.rest.repos.removeCollaborator(data)
    }
  }
}
