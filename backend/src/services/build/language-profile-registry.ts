// The catalog resolves persisted identities independently of admission rollout.
export const buildLanguages = ['c', 'cpp', 'python', 'javascript', 'typescript'] as const;
export type BuildLanguage = typeof buildLanguages[number];
const profiles = [
  { language: 'cpp', platform: 'linux/amd64', imageProfile: 'linux-amd64-cpp-gcc14', abiProfile: 'gcc-14-linux-amd64', capability: 'cpp.gcc14', digestSetting: 'cppImageDigest', artifactType: 'elf_binary', enabled: true },
  { language: 'cpp', platform: 'linux/arm64', imageProfile: 'linux-arm64-cpp-gcc14', abiProfile: 'gcc-14-linux-arm64', capability: 'cpp.gcc14', digestSetting: 'cppImageDigest', artifactType: 'elf_binary', enabled: true },
  { language: 'python', platform: 'linux/amd64', imageProfile: 'linux-amd64-python312', abiProfile: 'python-3.12-linux-amd64', capability: 'python.3.12', digestSetting: 'pythonImageDigest', artifactType: 'python_bundle', enabled: true },
  { language: 'python', platform: 'linux/arm64', imageProfile: 'linux-arm64-python312', abiProfile: 'python-3.12-linux-arm64', capability: 'python.3.12', digestSetting: 'pythonImageDigest', artifactType: 'python_bundle', enabled: true },
  { language: 'c', platform: 'linux/amd64', imageProfile: 'linux-amd64-c-gcc14', abiProfile: 'gcc-14-linux-amd64', capability: 'c.gcc14', digestSetting: 'cppImageDigest', artifactType: 'elf_binary', enabled: true },
  { language: 'javascript', platform: 'linux/amd64', imageProfile: 'linux-amd64-node24-js', abiProfile: 'node-24-linux-amd64', capability: 'javascript.node24', digestSetting: 'nodeImageDigest', artifactType: 'node_bundle', enabled: false },
  { language: 'typescript', platform: 'linux/amd64', imageProfile: 'linux-amd64-node24-ts59', abiProfile: 'node-24-linux-amd64', capability: 'typescript.tsc59', digestSetting: 'nodeImageDigest', artifactType: 'node_bundle', enabled: false },
] as const;

export type RegisteredBuildProfile = typeof profiles[number];
export type ActiveBuildProfile = Extract<RegisteredBuildProfile, { enabled: true }>;

export function findRegisteredBuildProfile(language: string, platform: string): RegisteredBuildProfile | undefined {
  const profile = profiles.find(p => p.language === language && p.platform === platform);
  return profile ? { ...profile } : undefined;
}

export function findRegisteredBuildProfileByName(language: string, imageProfile: string): RegisteredBuildProfile | undefined {
  const profile = profiles.find(p => p.language === language && p.imageProfile === imageProfile);
  return profile ? { ...profile } : undefined;
}

export function findAdmissibleBuildProfile(language: string, platform: string, nodeBuildsEnabled = false): RegisteredBuildProfile | undefined {
  if (platform !== 'linux/amd64') return undefined;
  const profile = findRegisteredBuildProfile(language, platform);
  if (profile?.artifactType === 'node_bundle') return nodeBuildsEnabled ? profile : undefined;
  return profile?.enabled ? profile : undefined;
}

export function findActiveBuildProfile(language: string, platform: string): ActiveBuildProfile | undefined {
  const profile = findRegisteredBuildProfile(language, platform);
  return profile?.enabled ? profile : undefined;
}

export function findActiveBuildProfileByName(language: string, imageProfile: string): ActiveBuildProfile | undefined {
  const profile = profiles.find((p): p is ActiveBuildProfile =>
    p.enabled && p.language === language && p.imageProfile === imageProfile);
  return profile ? { ...profile } : undefined;
}

export function isActiveBuildLanguage(language: string): boolean {
  return profiles.some(p => p.enabled && p.language === language);
}
