// const { restEndpointMethods } = require('@octokit/plugin-rest-endpoint-methods')
// const EndPoints = require('@octokit/plugin-rest-endpoint-methods')
const ErrorStash = require('./errorStash')
const NopCommand = require('../nopcommand')
const MergeDeep = require('../mergeDeep')
const env = require('../env')
const ignorableFields = [
  'id',
  'node_id',
  'full_name',
  'private',
  'fork',
  'created_at',
  'updated_at',
  'pushed_at',
  'size',
  'stargazers_count',
  'watchers_count',
  'language',
  'forks_count',
  'disabled',
  'open_issues_count',
  'license',
  'allow_forking',
  'is_template',
  'forks',
  'open_issues',
  'watchers',
  'temp_clone_token',
  'organization',
  'security',
  'security_and_analysis',
  'network_count',
  'subscribers_count',
  'mediaType',
  'owner',
  'org',
  'force_create',
  'auto_init',
  'repo',
  'archived',
  // GitHub retired repository Downloads and always returns false here, so comparing
  // it would report a change on every sync.
  'has_downloads'
]

module.exports = class Repository extends ErrorStash {
  constructor (nop, github, repo, settings, installationId, log, errors) {
    super(errors)
    this.installationId = installationId
    this.github = github
    this.settings = Object.assign({ mediaType: { previews: ['nebula-preview'] } }, settings, repo)
    this.topics = this.settings.topics
    this.security = this.settings.security
    this.repo = repo
    this.log = log
    this.nop = nop
    this.force_create = this.settings.force_create
    this.template = this.settings.template
    delete this.settings.topics
    delete this.settings.force
    delete this.settings.template
  }

  sync () {
    const resArray = []
    this.log.debug(`Syncing Repo ${this.settings.name}`)
    this.settings.name = this.settings.name || this.settings.repo
    // Change signals consumed by Settings suborg re-evaluation.
    this.hasChanges = false
    this.renamed = false
    this.created = false
    // let hasChanges = false
    // let hasTopicChanges = false
    return this.github.rest.repos.get(this.repo)
      .then(resp => {
        const mergeDeep = new MergeDeep(this.log, this.github, ignorableFields)

        const changes = mergeDeep.compareDeep(resp.data, this.settings)
        // hasChanges = changes.additions.length > 0 || changes.modifications.length > 0

        const topicChanges = mergeDeep.compareDeep({ entries: resp.data.topics }, { entries: this.topics })
        // hasTopicChanges = topicChanges.additions.length > 0 || topicChanges.modifications.length > 0

        this.hasChanges = !!(changes.hasChanges || topicChanges.hasChanges)
        // A repo rename (changing the slug) shows up as a `name` modification.
        if (changes.hasChanges && this.settings.name && resp.data.name && this.settings.name !== resp.data.name) {
          this.renamed = true
        }

        // const results = JSON.stringify(changes, null, 2)
        const results = { msg: `${this.constructor.name} settings changes`, additions: changes.additions, modifications: changes.modifications, deletions: changes.deletions }

        this.log.debug(`Result of comparing repo for changes = ${JSON.stringify(results)}`)

        // const topicResults = JSON.stringify(topicChanges, null, 2)
        const topicResults = { msg: `${this.constructor.name} settings changes for topics`, additions: topicChanges.additions, modifications: topicChanges.modifications, deletions: topicChanges.deletions }
        this.log.debug(`Result of comparing topics for changes source ${JSON.stringify(resp.data.topics)} target ${JSON.stringify(this.topics)} = ${JSON.stringify(topicResults)}`)

        if (this.nop && changes.hasChanges) {
          resArray.push(new NopCommand('Repository', this.repo, null, results))
        }
        if (this.nop && topicChanges.hasChanges) {
          resArray.push(new NopCommand('Repository', this.repo, null, topicResults))
        }
        const promises = []
        if (topicChanges.hasChanges) {
          if (!this.nop) {
            this.log.info(`Applying topic changes to ${this.repo.owner}/${this.repo.repo} (the diff is logged at debug level)`)
          }
          promises.push(this.updatetopics(resp.data, resArray))
        }
        if (changes.hasChanges) {
          this.log.debug('There are repo changes')
          if (!this.nop) {
            this.log.info(`Applying repository settings changes to ${this.repo.owner}/${this.repo.repo} (the diff is logged at debug level)`)
          }
          let updateDefaultBranchPromise = Promise.resolve()
          if (this.settings.default_branch && (resp.data.default_branch !== this.settings.default_branch)) {
            this.log.debug('There is a rename of the default branch')
            updateDefaultBranchPromise = this.updateDefaultBranch(resp.data.default_branch, this.settings.default_branch, resArray)
          }
          // Remove topics as it would be handled seperately
          delete this.settings.topics
          const updateRepoPromise = updateDefaultBranchPromise.then(() => this.updaterepo(resArray))
          promises.push(updateRepoPromise.then(() => {
            return this.updateSecurity(resp.data, resArray)
          }))
          promises.push(updateRepoPromise.then(() => {
            return this.updateAutomatedSecurityFixes(resp.data, resArray)
          }))
        } else {
          promises.push(this.updateSecurity(resp.data, resArray))
        }
        // Settle every side effect in both modes. In NOP mode they used to be left
        // unawaited, so a failure (e.g. creating the default branch of an empty repo)
        // became an unhandled rejection; in apply mode it fell through to the 404
        // handler below and was mistaken for a missing repo.
        const settled = Promise.all(promises.map(p => Promise.resolve(p).catch(e => this.handleSideEffectError(e, resArray))))
        return this.nop ? settled.then(() => resArray) : settled
      }).catch(e => {
        if (e.status === 404) {
          if (this.force_create) {
            this.hasChanges = true
            this.created = true
            if (this.template) {
              this.log.debug(`Creating repo using template ${this.template}`)
              const options = { template_owner: this.repo.owner, template_repo: this.template, owner: this.repo.owner, name: this.repo.repo, private: (this.settings.private ? this.settings.private : true), description: this.settings.description ? this.settings.description : '' }

              if (this.nop) {
                this.log.debug(`Creating Repo using template ${JSON.stringify(this.github.rest.repos.createUsingTemplate.endpoint(options))}  `)
                resArray.push(new NopCommand(this.constructor.name, this.repo, this.github.rest.repos.createUsingTemplate.endpoint(options), 'Create Repo Using Template'))
                return Promise.resolve(resArray)
              }
              return this.github.rest.repos.createUsingTemplate(options)
            } else {
              // https://docs.github.com/en/rest/repos/repos#create-an-organization-repository uses org instead of owner like
              // the API to create a repo with a template
              this.settings.org = this.settings.owner
              this.log.debug('Creating repo with settings ', this.settings)
              if (this.nop) {
                this.log.debug(`Creating Repo ${JSON.stringify(this.github.rest.repos.createInOrg.endpoint(this.settings))}  `)
                return Promise.resolve([
                  new NopCommand(this.constructor.name, this.repo, this.github.rest.repos.createInOrg.endpoint(this.settings), 'Create Repo')
                ])
              }
              return this.github.rest.repos.createInOrg(this.settings)
            }
          } else {
            if (this.nop) {
              return Promise.resolve([
                new NopCommand(this.constructor.name, this.repo, null, 'Force_create is false. Skipping repo creation')
              ])
            }
          }
        } else {
          this.logError(` Error ${JSON.stringify(e)}`)
        }
      })
  }

  handleSideEffectError (e, resArray) {
    const msg = `Error applying repository settings for ${this.repo.owner}/${this.repo.repo}: ${e && e.message ? e.message : JSON.stringify(e)}`
    if (this.nop) {
      resArray.push(new NopCommand(this.constructor.name, this.repo, null, msg, 'ERROR'))
    }
    this.logError(msg)
  }

  updateDefaultBranch (oldname, newname, resArray) {
    this.log.debug(`Checking if ${newname} is already a branch`)
    return this.github.rest.repos.getBranch({
      owner: this.settings.owner,
      repo: this.settings.repo,
      branch: newname
    }).then((res) => {
      this.log.debug(`Branch ${newname} already exists. Making it the default branch`)
      // If the old branch was renamed github will find the branch with the oldname the branch but the ref doesn't exist
      // So we'd have to rename it back to the oldname
      if (res.data.name !== newname) {
        return this.createOrRenameBranch(oldname, newname, resArray)
      } else {
        const parms = {
          owner: this.settings.owner,
          repo: this.settings.repo,
          default_branch: newname
        }
        if (this.nop) {
          resArray.push(new NopCommand(this.constructor.name, this.repo, this.github.rest.repos.update.endpoint(parms), 'Update Repo'))
        } else {
          this.log.debug(`Updating repo with settings ${JSON.stringify(parms)}`)
          return this.github.rest.repos.update(parms)
        }
      }
    }).catch(e => {
      if (e.status === 404) {
        return this.createOrRenameBranch(oldname, newname, resArray)
      } else {
        this.logError(`Error ${JSON.stringify(e)}`)
      }
    })
  }

  // Decide how to reconcile a missing default branch based on the
  // CREATE_DEFAULT_BRANCH feature flag. When enabled, a new branch is created
  // off the current default branch and promoted to default, leaving the existing
  // default branch untouched. When disabled (default), the current default branch
  // is renamed (the historical behavior).
  createOrRenameBranch (oldname, newname, resArray) {
    if (env.CREATE_DEFAULT_BRANCH) {
      return this.createDefaultBranch(oldname, newname, resArray)
    }
    return this.renameBranch(oldname, newname, resArray)
  }

  createDefaultBranch (oldname, newname, resArray) {
    this.log.debug(`Branch ${newname} does not exist. Creating it from the current default branch ${oldname} and making it the default`)
    return this.github.rest.repos.getBranch({
      owner: this.settings.owner,
      repo: this.settings.repo,
      branch: oldname
    }).then((res) => {
      const sha = res.data.commit.sha
      const createRefParms = {
        owner: this.settings.owner,
        repo: this.settings.repo,
        ref: `refs/heads/${newname}`,
        sha
      }
      const updateParms = {
        owner: this.settings.owner,
        repo: this.settings.repo,
        default_branch: newname
      }
      if (this.nop) {
        resArray.push(new NopCommand(this.constructor.name, this.repo, this.github.rest.git.createRef.endpoint(createRefParms), `Create default branch ${newname} from ${oldname}`))
        resArray.push(new NopCommand(this.constructor.name, this.repo, this.github.rest.repos.update.endpoint(updateParms), `Set default branch to ${newname}`))
        return Promise.resolve(resArray)
      }
      this.log.info(`Creating branch ${newname} from ${oldname} (${sha}) and setting it as the default branch`)
      return this.github.rest.git.createRef(createRefParms).then(() => {
        return this.github.rest.repos.update(updateParms)
      })
    }).catch(e => {
      this.logError(`Error creating default branch ${newname} from ${oldname}: ${JSON.stringify(e)}`)
      throw e
    })
  }

  renameBranch (oldname, newname, resArray) {
    this.log.error(`Branch ${newname} does not exist. So renaming the current default branch ${oldname} to ${newname}`)
    const parms = {
      owner: this.settings.owner,
      repo: this.settings.repo,
      branch: oldname,
      new_name: newname
    }
    this.log.info(`Rename default branch repo with settings ${JSON.stringify(parms)}`)
    if (this.nop) {
      resArray.push(new NopCommand(this.constructor.name, this.repo, this.github.rest.repos.renameBranch.endpoint(parms), `Repo rename default branch to ${this.settings.default_branch}, and delete ${oldname} if the rename leaves it behind`))
    } else {
      return this.github.rest.repos.renameBranch(parms).then(() => this.deleteLeftoverBranch(oldname, newname))
    }
  }

  // When the old default branch is protected, GitHub copies its protection to the
  // new branch and makes it the default, but rejects the update of the old ref.
  // This finishes the rename while the old branch is protected and still points at
  // the new one. An unprotected old branch is left for GitHub's own rename to remove.
  deleteLeftoverBranch (oldname, newname) {
    const owner = this.settings.owner
    const repo = this.settings.repo
    const getSha = branch => this.github.rest.git.getRef({ owner, repo, ref: `heads/${branch}` }).then(res => res.data.object.sha)
    const getProtection = this.github.rest.repos.getBranchProtection({ owner, repo, branch: oldname })
    return Promise.all([getSha(oldname), getSha(newname), getProtection]).then(([oldSha, newSha, { data: protection }]) => {
      if (oldSha !== newSha) {
        this.log.info(`Keeping ${oldname}, which no longer points at ${newname}`)
        return
      }
      this.log.info(`Deleting ${oldname}, which the rename to ${newname} left behind`)
      return this.github.rest.repos.deleteBranchProtection({ owner, repo, branch: oldname })
        .then(() => this.deleteRefIfUnchanged(oldname, oldSha))
        .catch(e => {
          this.logError(`Could not delete ${oldname}, so its protection is put back: ${JSON.stringify(e)}`)
          return this.github.rest.repos.updateBranchProtection({ owner, repo, branch: oldname, ...branchProtectionParams(protection) })
            .then(() => {
              if (protection.required_signatures && protection.required_signatures.enabled) {
                return this.github.rest.repos.createCommitSignatureProtection({ owner, repo, branch: oldname })
              }
            })
        })
    }).catch(e => {
      if (e.status !== 404) {
        this.logError(`Error deleting ${oldname} after renaming it to ${newname}: ${JSON.stringify(e)}`)
      }
    })
  }

  // Deletes the branch only if it still points at sha, so a push after the check isn't lost.
  deleteRefIfUnchanged (branch, sha) {
    return this.github.rest.repos.get({ owner: this.settings.owner, repo: this.settings.repo }).then(({ data }) => this.github.graphql(
      'mutation($repositoryId: ID!, $name: GitRefname!, $beforeOid: GitObjectID!) { updateRefs(input: { repositoryId: $repositoryId, refUpdates: [{ name: $name, beforeOid: $beforeOid, afterOid: "0000000000000000000000000000000000000000" }] }) { clientMutationId } }',
      { repositoryId: data.node_id, name: `refs/heads/${branch}`, beforeOid: sha }
    ))
  }

  updaterepo (resArray) {
    this.log.debug(`Updating repo with settings ${JSON.stringify(this.topics)} ${JSON.stringify(this.settings)}`)
    if (this.nop) {
      resArray.push(new NopCommand(this.constructor.name, this.repo, this.github.rest.repos.update.endpoint(this.settings), 'Update Repo'))
      return Promise.resolve(resArray)
    }
    return this.github.rest.repos.update(this.settings)
  }

  updatetopics (repoData, resArray) {
    const parms = {
      owner: this.settings.owner,
      repo: this.settings.repo,
      names: this.topics,
      mediaType: {
        previews: ['mercy']
      }
    }

    if (this.topics) {
      // if (repoData.data?.topics.length !== this.topics.length ||
      //   !repoData.data?.topics.every(t => this.topics.includes(t))) {
      this.log.debug(`Updating repo with topics ${this.topics.join(',')}`)
      if (this.nop) {
        resArray.push((new NopCommand(this.constructor.name, this.repo, this.github.rest.repos.replaceAllTopics.endpoint(parms), 'Update Topics')))
        return Promise.resolve(resArray)
      }
      return this.github.rest.repos.replaceAllTopics(parms)
      // } else {
      //   this.log.debug(`no need to update topics for ${repoData.data.name}`)
      //   if (this.nop) {
      //     //resArray.push((new NopCommand(this.constructor.name, this.repo, null, `no need to update topics for ${repoData.data.name}`)))
      //     return Promise.resolve([])
      //   }
      // }
    }
  }

  // Added support for Code Security and Analysis
  updateSecurity (repoData, resArray) {
    if (this.security?.enableVulnerabilityAlerts === true || this.security?.enableVulnerabilityAlerts === false) {
      this.log.debug(`Found repo with security settings ${JSON.stringify(this.security)}`)
      if (this.security.enableVulnerabilityAlerts === true) {
        this.log.debug(`Enabling Dependabot alerts for owner: ${repoData.owner.login} and repo ${repoData.name}`)
        if (this.nop) {
          resArray.push((new NopCommand(this.constructor.name, this.repo, this.github.rest.repos.enableVulnerabilityAlerts.endpoint({
            owner: repoData.owner.login,
            repo: repoData.name
          }), 'Enabling Dependabot alerts')))
          return Promise.resolve(resArray)
        }
        return this.github.rest.repos.enableVulnerabilityAlerts({
          owner: repoData.owner.login,
          repo: repoData.name
        })
      } else {
        this.log.debug(`Disabling Dependabot alerts for for owner: ${repoData.owner.login} and repo ${repoData.name}`)
        if (this.nop) {
          resArray.push((new NopCommand(this.constructor.name, this.repo, this.github.rest.repos.disableVulnerabilityAlerts.endpoint({
            owner: repoData.owner.login,
            repo: repoData.name
          }), 'Disabling Dependabot alerts')))
          return Promise.resolve(resArray)
        }
        return this.github.rest.repos.disableVulnerabilityAlerts({
          owner: repoData.owner.login,
          repo: repoData.name
        })
      }
    } else {
      this.log.debug(`no need to update security for ${repoData.name}`)
      if (this.nop) {
        // resArray.push((new NopCommand(this.constructor.name, this.repo, null, `no need to update security for ${repoData.name}`)))
        return Promise.resolve([])
      }
    }
  }

  updateAutomatedSecurityFixes (repoData, resArray) {
    if (this.security?.enableAutomatedSecurityFixes === true || this.security?.enableAutomatedSecurityFixes === false) {
      if (this.security.enableAutomatedSecurityFixes === true) {
        this.log.debug(`Enabling Dependabot security updates for owner: ${repoData.owner.login} and repo ${repoData.name}`)
        if (this.nop) {
          resArray.push((new NopCommand(this.constructor.name, this.repo, this.github.rest.repos.enableAutomatedSecurityFixes.endpoint({
            owner: repoData.owner.login,
            repo: repoData.name
          }), 'Enabling Dependabot security updates')))
          return Promise.resolve(resArray)
        }
        return this.github.rest.repos.enableAutomatedSecurityFixes({
          owner: repoData.owner.login,
          repo: repoData.name
        })
      } else {
        this.log.debug(`Disabling Dependabot security updates for owner: ${repoData.owner.login} and repo ${repoData.name}`)
        if (this.nop) {
          resArray.push((new NopCommand(this.constructor.name, this.repo, this.github.rest.repos.disableAutomatedSecurityFixes.endpoint({
            owner: repoData.owner.login,
            repo: repoData.name
          }), 'Disabling Dependabot security updates')))
          return Promise.resolve(resArray)
        }
        return this.github.rest.repos.disableAutomatedSecurityFixes({
          owner: repoData.owner.login,
          repo: repoData.name
        })
      }
    }
  }
}

// Converts branch protection as read from the API into the parameters that set it.
function branchProtectionParams (protection) {
  const enabled = setting => Boolean(setting && setting.enabled)
  const actors = list => list && {
    users: (list.users || []).map(user => user.login),
    teams: (list.teams || []).map(team => team.slug),
    apps: (list.apps || []).map(app => app.slug)
  }
  const checks = protection.required_status_checks
  const reviews = protection.required_pull_request_reviews
  return {
    required_status_checks: checks ? { strict: checks.strict, contexts: checks.contexts } : null,
    enforce_admins: enabled(protection.enforce_admins),
    required_pull_request_reviews: reviews
      ? {
          dismissal_restrictions: actors(reviews.dismissal_restrictions),
          dismiss_stale_reviews: reviews.dismiss_stale_reviews,
          require_code_owner_reviews: reviews.require_code_owner_reviews,
          required_approving_review_count: reviews.required_approving_review_count,
          require_last_push_approval: reviews.require_last_push_approval,
          bypass_pull_request_allowances: actors(reviews.bypass_pull_request_allowances)
        }
      : null,
    restrictions: actors(protection.restrictions) || null,
    required_linear_history: enabled(protection.required_linear_history),
    allow_force_pushes: enabled(protection.allow_force_pushes),
    allow_deletions: enabled(protection.allow_deletions),
    block_creations: enabled(protection.block_creations),
    required_conversation_resolution: enabled(protection.required_conversation_resolution),
    lock_branch: enabled(protection.lock_branch),
    allow_fork_syncing: enabled(protection.allow_fork_syncing)
  }
}
