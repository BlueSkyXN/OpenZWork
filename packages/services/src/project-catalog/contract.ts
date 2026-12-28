import type { IProjectService, VirtualProject } from "#src/project/contract.js";
import type {
  IRemoteProjectService,
  RemoteProjectDirectory,
} from "#src/remote-projects/contract.js";
export type { VirtualProject, RemoteProjectDirectory };
export interface ProjectCatalogPort {
  projectService: Pick<IProjectService, "readProjects">;
  remoteProjectService?: Pick<IRemoteProjectService, "readDirectory">;
}
export interface ProjectCatalogSnapshot {
  projects: VirtualProject[];
  directory: RemoteProjectDirectory;
  /** OW-P109：没有成功核对的远端入口不等于已确认的空目录。 */
  unavailableEntries?: RemoteProjectDirectory["entries"];
}
