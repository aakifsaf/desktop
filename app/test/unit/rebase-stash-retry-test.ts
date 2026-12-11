import assert from 'node:assert'
import { after, before, describe, it, mock } from 'node:test'
import type { TestContext } from 'node:test'
import { writeFile } from 'fs/promises'
import * as Path from 'path'
import { exec } from 'dugite'
import type { AppStore } from '../../src/lib/stores/app-store'
import type { Dispatcher } from '../../src/ui/dispatcher/dispatcher'
import type { TestStatsDatabase } from '../helpers/databases/test-stats-database'
import { PopupType } from '../../src/models/popup'
import { RetryActionType } from '../../src/models/retry-actions'
import { TipState } from '../../src/models/tip'
import { setupEmptyRepository } from '../helpers/repositories'
import { makeCommit } from '../helpers/repository-scaffolding'

describe('Dispatcher rebase stash and continue (#21904)', () => {
  let appStore: AppStore
  let dispatcher: Dispatcher
  let statsDb: TestStatsDatabase

  before(async () => {
    mock.module('../../src/ui/main-process-proxy', {
      namedExports: {
        ...(await import('../../src/ui/main-process-proxy')),
        getAppMenu: () => {},
      },
    })
    const { AppStore } = await import('../../src/lib/stores/app-store')
    const { Dispatcher } = await import('../../src/ui/dispatcher/dispatcher')
    const { localChangesOverwrittenHandler } = await import(
      '../../src/ui/dispatcher/error-handlers'
    )
    const { AliveStore } = await import('../../src/lib/stores/alive-store')
    const { CopilotStore } = await import('../../src/lib/stores/copilot-store')
    const { NotificationsStore } = await import(
      '../../src/lib/stores/notifications-store'
    )
    const { PullRequestCoordinator } = await import(
      '../../src/lib/stores/pull-request-coordinator'
    )
    const { createTestStores } = await import(
      '../helpers/app-store-test-harness'
    )
    const { StatsStore } = await import('../../src/lib/stats')
    const { TestStatsDatabase } = await import(
      '../helpers/databases/test-stats-database'
    )
    const { TestActivityMonitor } = await import(
      '../helpers/test-activity-monitor'
    )
    const { fakePost } = await import('../fake-stats-post')

    mock.method(window, 'setTimeout', () => 0)
    mock.method(window, 'requestAnimationFrame', () => 0)
    mock.method(window, 'addEventListener', () => {})

    const stores = createTestStores()
    mock.method(
      stores.repositoriesStore,
      'getLastStashCheckDate',
      async () => null
    )
    mock.method(
      stores.repositoriesStore,
      'updateLastStashCheckDate',
      async () => {}
    )
    statsDb = new TestStatsDatabase()
    await statsDb.reset()
    const statsStore = new StatsStore(
      statsDb,
      new TestActivityMonitor(),
      fakePost
    )
    const coordinator = new PullRequestCoordinator(
      stores.pullRequestStore,
      stores.repositoriesStore
    )
    appStore = new AppStore(
      stores.gitHubUserStore,
      stores.cloningRepositoriesStore,
      stores.issuesStore,
      statsStore,
      stores.signInStore,
      stores.accountsStore,
      stores.repositoriesStore,
      coordinator,
      stores.repositoryStateCache,
      stores.apiRepositoriesStore,
      new NotificationsStore(
        stores.accountsStore,
        new AliveStore(stores.accountsStore),
        coordinator,
        statsStore,
        stores.repositoriesStore
      ),
      new CopilotStore(stores.accountsStore)
    )
    dispatcher = new Dispatcher(
      appStore,
      stores.repositoryStateCache,
      statsStore,
      stores.commitStatusStore
    )
    dispatcher.registerErrorHandler(localChangesOverwrittenHandler)
    appStore.onDidError(error => dispatcher.postError(error))
  })

  after(() => {
    statsDb?.close()
    mock.restoreAll()
  })

  it('completes the rebase after stashing changes and continuing', async (t: TestContext) => {
    const repository = await setupEmptyRepository(t)
    t.after(() => appStore['gitStoreCache'].remove(repository))

    await makeCommit(repository, {
      commitMessage: 'Initial commit',
      entries: [
        { path: 'file.txt', contents: 'base\n' },
        { path: 'other.txt', contents: 'other\n' },
      ],
    })
    await exec(['branch', '-M', 'main'], repository.path)

    // Create feature branch off initial commit and add a commit
    await exec(['checkout', '-b', 'feature'], repository.path)
    await makeCommit(repository, {
      commitMessage: 'Feature commit',
      entries: [{ path: 'other.txt', contents: 'feature\n' }],
    })

    // Advance main with a non-conflicting commit
    await exec(['checkout', 'main'], repository.path)
    await makeCommit(repository, {
      commitMessage: 'Main commit',
      entries: [{ path: 'file.txt', contents: 'main\n' }],
    })

    // Switch back to feature and make an uncommitted change
    await exec(['checkout', 'feature'], repository.path)
    await writeFile(Path.join(repository.path, 'file.txt'), 'uncommitted\n')

    await appStore._refreshRepository(repository)

    const { branchesState } = appStore['repositoryStateCache'].get(repository)
    const mainBranch = branchesState.allBranches.find(b => b.name === 'main')
    const featureBranch =
      branchesState.tip.kind === TipState.Valid
        ? branchesState.tip.branch
        : null
    assert.ok(mainBranch !== undefined)
    assert.ok(featureBranch !== null)

    await dispatcher.showPopup({
      type: PopupType.MultiCommitOperation,
      repository,
    })

    await dispatcher.startRebase(repository, mainBranch, featureBranch, [], {
      continueWithForcePush: true,
    })

    const popup = appStore.getState().currentPopup
    assert.equal(popup?.type, PopupType.LocalChangesOverwritten)
    if (popup?.type !== PopupType.LocalChangesOverwritten) {
      assert.fail('Expected LocalChangesOverwritten popup')
    }
    assert.equal(popup.retryAction.type, RetryActionType.Rebase)

    // MultiCommitOperation state should already be cleared on RebaseResult.Error
    assert.equal(
      appStore['repositoryStateCache'].get(repository)
        .multiCommitOperationState,
      null
    )

    // Simulate clicking "Stash changes and continue"
    const createdStash = await dispatcher.createStashForCurrentBranch(
      repository,
      false
    )
    assert.equal(createdStash, true)
    dispatcher.closePopup(PopupType.LocalChangesOverwritten)

    await dispatcher.performRetry(popup.retryAction)

    // Verify feature is now rebased onto main's tip
    const mergeBaseResult = await exec(
      ['merge-base', 'main', 'feature'],
      repository.path
    )
    assert.equal(mergeBaseResult.stdout.trim(), mainBranch.tip.sha)

    const stateAfter = appStore['repositoryStateCache'].get(repository)
    assert.equal(stateAfter.multiCommitOperationState, null)
    assert.equal(
      appStore['popupManager'].areTherePopupsOfType(
        PopupType.MultiCommitOperation
      ),
      false
    )
  })
})
