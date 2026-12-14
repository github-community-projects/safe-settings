# Contributing

:wave: Hi there!
We're thrilled that you'd like to contribute to this project. Your help is essential for keeping it great.

## Submitting a pull request

[Pull Requests][pulls] are used for adding new playbooks, roles, and documents to the repository, or editing the existing ones.

### With write access

1. Clone the repository (only if you do not have write access)
1. Create a new branch: `git checkout -b my-branch-name`
1. Make your change
1. Push and [submit a pull request][pr]
1. Pat yourself on the back and wait for your pull request to be reviewed and merged.

### Without write access

1. [Fork][fork] and clone the repository
1. Create a new branch: `git checkout -b my-branch-name`
1. Make your change
1. Push to your fork and [submit a pull request][pr]
1. Pat your self on the back and wait for your pull request to be reviewed and merged.

Here are a few things you can do that will increase the likelihood of your pull request being accepted:

- Keep your change as focused as possible. If there are multiple changes you would like to make that are not dependent upon each other, consider submitting them as separate pull requests.
- Write [good commit messages](http://tbaggery.com/2008/04/19/a-note-about-git-commit-messages.html).

Work in Progress pull requests are also welcome to get feedback early on, or if there is something blocking you.

- Create a branch with a name that identifies the user and nature of the changes (similar to `user/branch-purpose`)
- Open a pull request and request a review from the `@github/ps-delivery` team

## Error handling in app code

Safe-settings runs as one long-lived Node.js process that handles many webhooks and syncs at once. A promise rejection that nothing catches crashes the whole process, which stops every sync running on that pod. Those syncs are not retried, because GitHub already recorded the webhook as delivered. [#1117](https://github.com/github-community-projects/safe-settings/pull/1117) fixed one such crash. Follow these rules when changing the code.

**Await or return every promise.** A `try`/`catch` or `.catch()` only sees errors from promises the code inside it waits on. If you start work and don't await or return its promise, any failure escapes every caller.

```js
// Don't: the side effects in `promises` are never awaited.
if (this.nop) {
  return Promise.resolve(resArray)
}
return Promise.all(promises)

// Do: wait for every side effect, and handle each failure.
const settled = Promise.all(promises.map(p =>
  Promise.resolve(p).catch(e => this.handleSideEffectError(e, resArray))
))
return this.nop ? settled.then(() => resArray) : settled
```

**Handle failures where they happen.** If one API call fails for one repo, report it for that repo and continue with the rest. Use the plugin's error stash (`this.logError()`, or a `NopCommand` with type `ERROR` in dry-run mode) so the failure appears in the check run. Don't let it end the whole sync.

**Don't treat every error as a missing resource.** Check `e.status` before acting on a 404, and make sure the 404 came from the request you expect. For example, a missing branch isn't a missing repo.

**Don't add a process-wide handler that swallows errors.** Registering a `process.on('unhandledRejection')` listener stops Node from crashing, and the process then keeps running in an unknown state. To report crashes, use `process.on('uncaughtExceptionMonitor', ...)`, which observes the error without preventing the exit. To report webhook handler failures, use `robot.onError(...)`. If you do add a handler that keeps the process alive, it should stop accepting new work, let in-progress syncs finish, then exit.

**Test the failure path.** For code that makes API calls, add a unit test where the call fails, and check that the error is reported and doesn't escape.

## Releasing

If you are the current maintainer of this action:

1. Create a [Tag](https://stackoverflow.com/questions/18216991/create-a-tag-in-a-github-repository)
2. Draft [Release](https://help.github.com/en/github/administering-a-repository/managing-releases-in-a-repository) document explaining details of Release
3. Look for approval from [CODEOWNERS](https://help.github.com/en/github/creating-cloning-and-archiving-repositories/about-code-owners)

## Resources

- [How to Contribute to Open Source](https://opensource.guide/how-to-contribute/)
- [Using Pull Requests](https://help.github.com/articles/about-pull-requests/)
- [GitHub Help](https://help.github.com)
- [Hello World JavaScript Action](https://github.com/actions/hello-world-javascript-action)
- [action.yml documentation](https://help.github.com/en/articles/metadata-syntax-for-github-actions)
- [toolkit documentation](https://github.com/actions/toolkit/blob/master/README.md#packages)
- [publish using ncc](https://github.com/zeit/ncc) 
- [versioning documentation](https://github.com/actions/toolkit/blob/master/docs/action-versioning.md)
- [actions tab](https://github.com/actions/typescript-action/actions) for runs of this action! :rocket:
- [create a v1 tag](https://github.com/actions/toolkit/blob/master/docs/action-versioning.md)

[pulls]: https://github.com/actionsdesk/semver/pulls
[pr]: https://github.com/github/github-demo-stack/compare
[fork]: https://github.com/github/github-demo-stack/fork
