import { defineRailway, project, service } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "kestrel";
export default defineRailway(() => {
  const kestrel = service("kestrel", {
    build: { buildEnvironment: "V3", builder: "DOCKERFILE", dockerfilePath: "./Dockerfile.app" },
    healthcheck: "/api/health",
    healthcheckTimeout: 120,
    replicas: { "iad": 1 },
  });

  return project("kestrel", {
    variables: { managed: false },
    resources: [kestrel],
  });
});
