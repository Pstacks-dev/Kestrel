import path from 'node:path';

/**
 * Resolve a workspace path as seen by the host Docker daemon.
 * The worker agent may run inside a container while talking to the host
 * daemon through /var/run/docker.sock; the daemon cannot bind-mount paths
 * that exist only in the agent container's filesystem namespace.
 *
 * Path arithmetic always uses POSIX semantics: the worker agent and the
 * Docker daemon it talks to live in Linux namespaces, so workspace paths
 * are POSIX even when this module is exercised from a Windows host.
 */
export function getDockerHostWorkspacePath(workerRoot, hostRoot, workspacePath) {
  const posix = path.posix;
  const resolvedWorkerRoot = posix.resolve(workerRoot);
  const resolvedWorkspace = posix.resolve(workspacePath);
  const relative = posix.relative(resolvedWorkerRoot, resolvedWorkspace);

  if (relative === '..' || relative.startsWith('../') || posix.isAbsolute(relative)) {
    throw new Error('Worker workspace must be inside KESTREL_WORKER_WORKDIR');
  }

  return posix.join(posix.resolve(hostRoot || workerRoot), relative);
}
