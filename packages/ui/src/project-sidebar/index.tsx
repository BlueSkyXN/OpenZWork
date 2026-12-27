import { SidebarTooltipProvider } from "@/ControlHintTooltip.js";
import { Button } from "@/components/ui/button.js";
import {
  DEFAULT_SIDEBAR_TASK_FILTERS,
  filterSidebarTree,
  hasSidebarTaskFilters,
  hasVisibleSidebarTasks,
} from "@/project-sidebar/task-filters.js";
export { readProjectSidebarView } from "@/project-sidebar/view-preference.js";
import { SortableProjects } from "@/project-sidebar/SortableProjects.js";
export { ArchiveManagement } from "@/project-sidebar/ArchiveManagement.js";
export { useWebRemoteControlRendererActions } from "@/project-sidebar/useWebRemoteControlRendererActions.js";
export { ProjectManagement } from "@/project-sidebar/ProjectManagement.js";
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ScrollFadeViewport } from "@/components/ui/scroll-fade-viewport.js";
import { TID_SIDEBAR } from "@zcode/shared/test-ids";
import { remoteHostIdFromWorkspaceIdentity } from "@/project-sidebar/contract.js";
import type {
  ProjectSidebarProps,
  VirtualProject,
  Locale,
  Theme,
  RemoteProjectHost,
  TaskRevealTarget,
} from "@/project-sidebar/contract.js";
import { useProjectPinIntent } from "@/project-sidebar/useProjectPinIntent.js";
import { ProjectTaskListContext } from "@/project-sidebar/ProjectTaskListContext.js";
import { useWebRemoteControlStatus } from "@/hooks/useWebRemoteControlStatus.js";
import { useProjectRemoteSync } from "@/project-sidebar/useProjectRemoteSync.js";
import { useProjectConnectionDiagnostics } from "@/project-sidebar/useProjectConnectionDiagnostics.js";
import { useWebRemoteControlFeatureEnabled } from "@/WebRemoteControlFeatureProvider.js";
import { useProjectDirectory } from "@/project-sidebar/ProjectDirectoryProvider.js";
export {
  ProjectDirectoryProvider,
  useOptionalProjectDirectory,
  useOptionalProjectDirectoryActions,
  useOptionalProjectSelectionDirectory,
} from "@/project-sidebar/ProjectDirectoryProvider.js";
export { ProjectComposerMenu } from "@/project-sidebar/ProjectComposerMenu.js";
import { useProjectTaskNavigation } from "@/project-sidebar/useProjectTaskNavigation.js";
import { useAppControlNavigation } from "@/project-sidebar/useAppControlNavigation.js";
import { useProjectFileTree } from "@/project-sidebar/useProjectFileTree.js";
import {
  selectProjectRows,
  selectSortedProjects,
  projectKey,
  projectHasUnread,
  projectSourceServerId,
} from "@/project-sidebar/view.js";
import { TaskGroupedView } from "@/project-sidebar/TaskGroupedView.js";
import { taskGroupKey } from "@/project-sidebar/grouped-view.js";
import { matchesRevealTask, useRevealTaskInViewport } from "@/project-sidebar/task-reveal.js";
import { ProjectTaskRows } from "@/project-sidebar/ProjectTaskRows.js";
import {
  ProjectSidebarNode,
  runProjectAction as action,
} from "@/project-sidebar/ProjectSidebarNode.js";
import { ProjectCreation } from "@/project-sidebar/ProjectCreation.js";
import { ProjectEditor } from "@/project-sidebar/ProjectEditor.js";
import { RemoteProjectPicker } from "@/project-sidebar/RemoteProjectPicker.js";
import { ProjectSections } from "@/project-sidebar/ProjectSections.js";
import { ProjectSidebarListHeader } from "@/project-sidebar/ProjectSidebarListHeader.js";
import { useZbotSurface } from "@/zbot-openzwork/index.js"; // OpenZWork(OZ-F015)
import { ProjectSidebarNavigation } from "@/project-sidebar/ProjectSidebarNavigation.js";
import { HomeOnlyWorkspaceRows } from "@/project-sidebar/HomeOnlyWorkspaceRows.js";
import { WorkspaceSidebarFooter } from "@/WorkspaceSidebarFooter.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { useZCodeStore } from "@/store/StoreProvider.js";
export { attachRemoteProjectWorkspace } from "@/project-sidebar/remote-navigation.js";
export { useRemoteWorkspaceConnectionGate } from "@/project-sidebar/useRemoteWorkspaceConnectionGate.js";
export { resolveEntryProject } from "@/project-sidebar/view.js";
export type {
  SidebarFileTreeOpenRequest,
  ProjectSidebarProps,
} from "@/project-sidebar/contract.js";

// 右侧面板显隐曾让所有项目的菜单和 Tooltip 重渲染；只隔离无关父更新，保留目录/context 订阅。
export const ProjectSidebar = memo(function ProjectSidebar(props: ProjectSidebarProps) {
  const {
    tree: authoritativeTree,
    factTree,
    directory,
    service,
    remoteService,
    availability,
    hostReadErrors,
    refresh,
    error,
    loading,
    preferences,
    groups,
    deviceNames,
    revealRequest,
    finishReveal,
  } = useProjectDirectory();
  // 合成：本方 sidebar filters 域（过滤树 + 未过滤目录给导航/移动目标）保留；
  // 上游 hook 签名更新（remoteSync 收窄、diiagnostics 增加 hostReadErrors）采纳。
  const { tree: unfilteredTree, pin } = useProjectPinIntent(authoritativeTree);
  const filters = preferences.filters;
  // OpenZWork(OZ-F006)：列表头和空态都只使用当前视图生效的筛选，避免遮住未读任务。
  const filtering = filters !== undefined && hasSidebarTaskFilters(filters);
  const zbot = useZbotSurface();
  const assistants = zbot?.overview;
  // OpenZWork(OZ-F015)：只去掉名册已绑定的普通行，不过滤 Host 目录或飞书的工作区选择。
  const { tree, unreadTree } = useMemo(() => {
    const visible = filters ? filterSidebarTree(unfilteredTree, filters) : unfilteredTree;
    if (!assistants?.enabled) return { tree: visible, unreadTree: authoritativeTree };
    const members = [assistants.core?.session, ...(assistants.companions ?? []).map(a => a.session)];
    const assistantKeys = new Set(members.flatMap(ref => ref
      ? [JSON.stringify([ref.workspaceIdentity?.trim() || ref.workspacePath, ref.sessionId])] : []));
    if (!assistantKeys.size) return { tree: visible, unreadTree: authoritativeTree };
    const isBound = (task: (typeof unfilteredTree.tasks)[number]) =>
      assistantKeys.has(JSON.stringify([task.workspaceIdentity?.trim() || task.workspacePath, task.taskId]));
    const dedicated = new Set<string>();
    const mixed = new Set<string>();
    // 依据完整目录判断项目归属，避免搜索、未读筛选临时隐藏其他任务时误判。
    for (const task of unfilteredTree.tasks) {
      if (!task.projectId || task.archived) continue;
      const key = projectKey({ id: task.projectId, hostId: task.hostId });
      (isBound(task) ? dedicated : mixed).add(key);
    }
    const tasks = visible.tasks.filter(task => !isBound(task));
    const projects = visible.projects.filter(p => !dedicated.has(projectKey(p)) || mixed.has(projectKey(p)));
    // 未读视图忽略普通筛选条件，但仍只保留一份助理入口。
    return { tree: { ...visible, tasks, projects }, unreadTree: {
      ...authoritativeTree, tasks: authoritativeTree.tasks.filter(task => !isBound(task)),
    } };
  }, [unfilteredTree, filters, assistants, authoritativeTree]);
  const remoteSync = useProjectRemoteSync(directory);
  const diagnostics = useProjectConnectionDiagnostics(directory, props, hostReadErrors);
  const navigateToTask = useProjectTaskNavigation(props, unfilteredTree, remoteService);
  useAppControlNavigation(props, unfilteredTree, navigateToTask);
  const dismissWelcome = zbot?.empty ? zbot.dismiss : undefined;
  const onSelectTask = useCallback<ProjectSidebarProps["onSelectTask"]>(
    (...args) => {
      void navigateToTask(...args).then(result => {
        if (result.status === "opened") dismissWelcome?.();
      });
    },
    [navigateToTask, dismissWelcome],
  );
  const { intl, localePreference, setLocalePreference } = useZCodeIntl();
  const tabStore = useTabStoreApi();
  const setTheme = useZCodeStore((state) => state.setTheme);
  const { view, setView } = preferences;
  const sidebarRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeTask = useZCodeSessionStore((state) =>
    revealRequest
      ? state.workspaces[props.workspaceIdentity?.trim() || props.workspacePath]?.activeTaskId
      : null,
  );
  const revealRow =
    revealRequest &&
    revealRequest.view === view &&
    view !== "unread" &&
    activeTask &&
    matchesRevealTask(
      {
        taskId: activeTask,
        workspacePath: props.workspacePath,
        workspaceIdentity: props.workspaceIdentity,
      },
      revealRequest.target,
    )
      ? (factTree.tasks.find(
          (task) => !task.archived && matchesRevealTask(task, revealRequest.target),
        ) ?? null)
      : null;
  const targetAddress = revealRow ? revealRequest?.target : undefined;
  const targetHost = revealRow?.hostId;
  const targetProject = revealRow?.projectId;
  const targetPinned = revealRow?.pinned;
  // 首发期间活动与标题会刷新行对象；只广播本次定位实际需要的稳定字段。
  const revealTarget = useMemo<TaskRevealTarget | null>(
    () =>
      targetAddress &&
      targetHost !== undefined &&
      targetProject !== undefined &&
      targetPinned !== undefined
        ? { ...targetAddress, hostId: targetHost, projectId: targetProject, pinned: targetPinned }
        : null,
    [targetAddress, targetHost, targetProject, targetPinned],
  );
  const revealProject =
    view === "projects" && revealTarget && !revealTarget.pinned && revealTarget.projectId
      ? authoritativeTree.projects.find(
          (project) =>
            !project.deleted &&
            project.id === revealTarget.projectId &&
            project.hostId === revealTarget.hostId,
        )
      : undefined;
  const completeReveal = useCallback(() => {
    if (revealRequest) finishReveal(revealRequest);
  }, [revealRequest, finishReveal]);
  useLayoutEffect(() => {
    if (!revealRequest) return;
    if (
      !revealTarget ||
      (view === "projects" &&
        revealTarget.projectId &&
        !revealTarget.pinned &&
        (!revealProject || availability.get(projectKey(revealProject))?.online === false))
    ) {
      completeReveal();
      return;
    }
    if (revealProject && !preferences.isExpanded(revealProject))
      preferences.setExpanded(revealProject, true);
  }, [revealRequest, revealTarget, revealProject, availability, preferences, view, completeReveal]);
  // 分组接纳独立于首发屏障；等真实分组投影出现，不先滚到临时顶层行。
  const groupReady =
    view !== "grouped" ||
    !revealTarget ||
    revealTarget.pinned ||
    !revealRequest?.expectedGroupId ||
    groups.parents.get(taskGroupKey(revealTarget)) === revealRequest.expectedGroupId;
  const reveal = groupReady ? revealTarget : null;
  useRevealTaskInViewport(sidebarRef, scrollRef, reveal, Boolean(revealRequest), completeReveal);
  const [groupedToolbar, setGroupedToolbar] = useState<HTMLDivElement | null>(null);
  const [groupedSticky, setGroupedSticky] = useState<HTMLDivElement | null>(null);
  const [editor, setEditor] = useState<{ project: VirtualProject | null } | null>(null);
  const [creating, setCreating] = useState(false);
  // 当前任务只影响远端“创建项目”的默认设备；分组继承在点击时读，
  // 避免本地会话/草稿切换让全部项目的菜单与 Tooltip 重渲染。
  const hasActiveRemoteTask = useZCodeSessionStore((state) =>
    Boolean(
      props.workspaceIdentity &&
      state.workspaces[props.workspaceIdentity.trim() || props.workspacePath]?.activeTaskId,
    ),
  );
  const [remotePicker, setRemotePicker] = useState<RemoteProjectHost | null>(null);
  const { openFiles, openTaskFiles } = useProjectFileTree(props, directory, remoteService);
  const remoteControlEnabled = useWebRemoteControlFeatureEnabled();
  const mobileStatus = useWebRemoteControlStatus({
    enabled: Boolean(props.isDesktop && remoteControlEnabled),
  });
  const mobileView = mobileStatus.mobileConnected ? mobileStatus.mobileViewState : null;
  const mobileActiveTaskKey =
    mobileView?.activeWorkspaceKey && mobileView.activeTaskId
      ? `${mobileView.activeWorkspaceKey}:${mobileView.activeTaskId}`
      : null;
  const taskPresentation = useMemo(
    () => ({
      revealTask: reveal,
      isWebRemoteControl: props.isWebRemoteControl,
      activeWorkspaceKey: props.workspaceIdentity?.trim() || props.workspacePath,
      mobileActiveTaskKey,
      onPin: pin,
      onOpenTaskFiles: openTaskFiles,
    }),
    [
      reveal,
      props.isWebRemoteControl,
      props.workspacePath,
      props.workspaceIdentity,
      mobileActiveTaskKey,
      pin,
      openTaskFiles,
    ],
  );
  const start = async (projectId?: string, hostId?: string, taskGroupId?: string | null) => {
    const activeTaskId = useZCodeSessionStore
      .getState()
      .getWorkspaceState(props.workspacePath, props.workspaceIdentity).activeTaskId;
    const inheritedGroup =
      view === "grouped" && !projectId && activeTaskId
        ? (groups.parents.get(
            taskGroupKey({
              taskId: activeTaskId,
              workspacePath: props.workspacePath,
              workspaceIdentity: props.workspaceIdentity,
            }),
          ) ?? null)
        : view === "grouped" && !projectId
          ? (useZCodeSessionStore
              .getState()
              .getWorkspaceState(props.workspacePath, props.workspaceIdentity).draftTaskGroupId ??
            null)
          : null;
    props.onCreateTask({
      projectId: projectId ?? null,
      taskGroupId: taskGroupId === undefined ? inheritedGroup : taskGroupId,
      ...(hostId ? { hostId } : {}),
    });
  };
  const projects = preferences.sort(selectSortedProjects(tree));
  const expandableProjects = projects.filter(
    (project) => availability.get(projectKey(project))?.online !== false,
  );
  const hasExpandedProjects = expandableProjects.some(preferences.isExpanded);
  const reorder = (active: string, over: string) => {
    const source = projects.find((item) => projectKey(item) === active);
    const target = projects.find((item) => projectKey(item) === over);
    if (!source || !target || source.pinned !== target.pinned) return;
    if (!source.pinned && preferences.projectSort === "activity") return;
    preferences.reorder(
      projects.filter((item) => item.pinned === source.pinned),
      active,
      over,
    );
  };
  const renderProject = (project: VirtualProject) => (
    <ProjectSidebarNode
      key={projectKey(project)}
      project={project}
      sortDisabled={!project.pinned && preferences.projectSort === "activity"}
      deviceLabel={deviceNames.get(projectSourceServerId(project) ?? "")}
      remoteHost={directory.hosts.find((host) => host.id === project.hostId)}
      diagnostics={diagnostics.get(project.hostId)}
      expanded={preferences.isExpanded(project)}
      onExpandedChange={preferences.setExpanded}
      hasUnread={projectHasUnread(authoritativeTree, project)}
      availability={availability.get(projectKey(project))}
      tasks={selectProjectRows(tree, {
        kind: "project",
        projectId: project.id,
        hostId: project.hostId,
      })}
      onSelect={onSelectTask}
      refresh={refresh}
      service={service}
      remoteService={remoteService}
      isDesktop={props.isDesktop}
      isWebRemoteControl={props.isWebRemoteControl}
      onCreateTask={props.onCreateTask}
      onReconnectRemoteWorkspace={props.onReconnectRemoteWorkspace}
      onEdit={setEditor}
      onViewFiles={openFiles}
      remoteActions={remoteSync.actions}
    />
  );
  const openSettings = useCallback(() => {
    tabStore.getState().openSettingsTab();
  }, [tabStore]);
  const changeLocale = useCallback(
    (value: string) => setLocalePreference(value as Locale | "system"),
    [setLocalePreference],
  );
  const changeTheme = useCallback((value: string) => setTheme(value as Theme), [setTheme]);
  // 手机远控 home-only 没有 base attachment，也就没有项目契约；改用 relay 层工作区列表与重连入口。
  const homeOnlySwitcher = service ? undefined : props.webRemoteControlWorkspaceSwitcher;
  const filterEmptyState =
    filtering && !loading && !hasVisibleSidebarTasks(tree, view) ? (
      <div
        data-testid="sidebar-filter-empty"
        className="space-y-2 px-4 py-5 text-ui-base text-foreground-subtle"
      >
        <p>{intl.formatMessage({ id: "sidebarFilters.empty" })}</p>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => preferences.setFilters(DEFAULT_SIDEBAR_TASK_FILTERS)}
        >
          {intl.formatMessage({ id: "sidebarFilters.clear" })}
        </Button>
      </div>
    ) : null;
  return (
    <ProjectTaskListContext.Provider value={taskPresentation}>
      <SidebarTooltipProvider>
        <aside
          ref={sidebarRef}
          data-testid={TID_SIDEBAR}
          className="flex h-full min-h-0 flex-col overflow-hidden"
        >
          <div
            className={`h-12 shrink-0 [app-region:drag] ${props.isWebRemoteControl ? "max-md:hidden" : ""}`}
          />
          {/* 内联改名聚焦曾把 hidden 容器横向滚动，导致手机整栏左移；滑动面板只裁切，不允许焦点滚动。 */}
          <div className="relative min-h-0 flex-1 overflow-clip">
            <div
              data-project-sidebar-panel="navigation"
              className="absolute inset-0 flex min-h-0 flex-col"
            >
              {/* 原因：顶层新建显式传 null 会抹掉当前项目；省略归属，让 Root 与快捷键共用继承路径。 */}
              {/* OpenZWork(OZ-F015)：助理和任务行共用分屏、主视图与手机切换流程。 */}
              <ProjectSidebarNavigation props={props} onCreate={zbot?.empty ? () => { zbot.dismiss(); props.onCreateTask(); } : props.onCreateTask} navigateToTask={navigateToTask} />
              <div
                data-testid="sidebar-task-list-region"
                className="flex min-h-0 flex-1 flex-col border-t border-border/50 pt-3 [anchor-name:--sidebar-task-list-divider]"
              >
                <ProjectSidebarListHeader
                  onOpenCommandCenter={props.onOpenCommandCenter}
                  view={view}
                  onViewChange={setView}
                  groupedActionsRef={setGroupedToolbar}
                  filters={homeOnlySwitcher ? undefined : filters}
                  onFiltersChange={preferences.setFilters}
                  projectSort={preferences.projectSort}
                  onProjectSortChange={preferences.setProjectSort}
                />
                {/* 原因：仅设 overflow-y:auto 会让拖拽位移打开水平滚动；列表始终只允许纵向滚动。 */}
                {/* 原因：项目侧栏迁移后普通滚动容器遗漏边缘渐隐；复用统一 mask，随实际滚动边界更新。 */}
                <div className="relative flex min-h-0 flex-1 flex-col">
                  <div ref={setGroupedSticky} />
                  <ScrollFadeViewport ref={scrollRef} className="overflow-x-hidden">
                    <div className="flex flex-col gap-3 pb-3">
                      {homeOnlySwitcher ? (
                        <HomeOnlyWorkspaceRows switcher={homeOnlySwitcher} />
                      ) : filterEmptyState && view !== "grouped" ? (
                        filterEmptyState
                      ) : view === "projects" ? (
                        <>
                          <ProjectTaskRows
                            kind="pinned"
                            tasks={selectProjectRows(tree, { kind: "pinned" })}
                            onSelect={onSelectTask}
                            refresh={refresh}
                          />
                          <SortableProjects
                            projects={projects.filter((project) => project.pinned)}
                            renderProject={renderProject}
                            onReorder={reorder}
                          />
                          <ProjectSections
                            tree={tree}
                            projects={projects}
                            directory={directory}
                            renderProject={renderProject}
                            onReorder={reorder}
                            loading={loading}
                            onSelect={onSelectTask}
                            refresh={refresh}
                            onCreate={() => action(() => start())}
                            onAddProject={() => setCreating(true)}
                            hasExpandedProjects={hasExpandedProjects}
                            canToggleProjects={expandableProjects.length > 0}
                            onToggleProjects={() =>
                              preferences.setAllExpanded(expandableProjects, !hasExpandedProjects)
                            }
                          />
                        </>
                      ) : view === "grouped" ? (
                        <>
                          {filterEmptyState}
                          <ProjectTaskRows
                            kind="pinned"
                            tasks={selectProjectRows(tree, { kind: "pinned" })}
                            onSelect={onSelectTask}
                            refresh={refresh}
                          />
                          <TaskGroupedView
                            tasks={tree.tasks}
                            filtersActive={filtering}
                            onSelect={onSelectTask}
                            refresh={refresh}
                            scrollRef={scrollRef}
                            toolbarTarget={groupedToolbar}
                            stickyTarget={groupedSticky}
                            workspacePath={props.workspacePath}
                            workspaceIdentity={props.workspaceIdentity}
                            onOpenAutomations={props.onOpenAutomations}
                            onCreate={(groupId) =>
                              action(() => start(undefined, undefined, groupId))
                            }
                          />
                        </>
                      ) : (
                        <ProjectTaskRows
                          key={view}
                          kind={view}
                          tasks={selectProjectRows(view === "unread" ? unreadTree : tree, {
                            kind: view,
                          })}
                          onSelect={onSelectTask}
                          refresh={refresh}
                        />
                      )}
                      {loading && !homeOnlySwitcher ? (
                        <p className="px-4 text-ui-sm text-foreground-subtle">
                          {intl.formatMessage({ id: "common.loading" })}
                        </p>
                      ) : null}
                      {error && !homeOnlySwitcher ? (
                        <p role="alert" className="px-4 text-ui-sm text-destructive">
                          {error}
                        </p>
                      ) : null}
                    </div>
                  </ScrollFadeViewport>
                </div>
              </div>
              <WorkspaceSidebarFooter
                className="pr-3"
                theme={props.theme}
                localeMenuValue={localePreference}
                onLocaleChange={changeLocale}
                onThemeChange={changeTheme}
                onSettingsButtonClick={openSettings}
                isDesktop={props.isDesktop}
              />
            </div>
          </div>
          {creating && service && remoteService ? (
            <ProjectCreation
              workspacePath={props.workspacePath}
              workspaceIdentity={props.workspaceIdentity}
              onCreateTask={props.onCreateTask}
              directory={directory}
              defaultDeviceId={
                hasActiveRemoteTask && props.workspaceIdentity
                  ? (remoteHostIdFromWorkspaceIdentity(props.workspaceIdentity) ?? "local")
                  : "local"
              }
              allowDeviceManagement={props.isDesktop === true}
              projects={tree.projects}
              service={service}
              remoteService={remoteService}
              onOpenRemoteWorkspace={props.onOpenRemoteWorkspace}
              onClose={() => setCreating(false)}
              onSaved={refresh}
            />
          ) : null}
          {remotePicker && service && remoteService ? (
            <RemoteProjectPicker
              key={remotePicker.membershipId}
              host={remotePicker}
              service={service}
              remoteService={remoteService}
              onClose={() => setRemotePicker(null)}
              onSaved={refresh}
            />
          ) : null}
          {editor && service ? (
            <ProjectEditor
              key={editor.project?.id ?? "new"}
              project={editor.project}
              host={directory.hosts.find((host) => host.id === editor.project?.hostId)}
              projects={tree.projects.filter(
                (project) => !availability.get(projectKey(project))?.entryId,
              )}
              service={service}
              onClose={() => setEditor(null)}
              onSaved={refresh}
              onDeleted={refresh}
            />
          ) : null}
          {remoteSync.dialog}
        </aside>
      </SidebarTooltipProvider>
    </ProjectTaskListContext.Provider>
  );
});

export { ComposerSubmissionPendingContext } from "@/project-sidebar/ComposerSubmissionPendingContext.js";

export { ProjectFolderIcon } from "./ProjectFolderIcon.js";
