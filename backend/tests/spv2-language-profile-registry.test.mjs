import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findRegisteredBuildProfile, findActiveBuildProfile,
  findActiveBuildProfileByName, findAdmissibleBuildProfile, isActiveBuildLanguage,
} from '../dist/src/services/build/language-profile-registry.js';

test('SPV2 existing language profiles preserve exact identities', () => {
  for (const [language, platform, name, abi, capability, digest, artifact] of [
    ['cpp', 'linux/amd64', 'linux-amd64-cpp-gcc14', 'gcc-14-linux-amd64', 'cpp.gcc14', 'cppImageDigest', 'elf_binary'],
    ['cpp', 'linux/arm64', 'linux-arm64-cpp-gcc14', 'gcc-14-linux-arm64', 'cpp.gcc14', 'cppImageDigest', 'elf_binary'],
    ['python', 'linux/amd64', 'linux-amd64-python312', 'python-3.12-linux-amd64', 'python.3.12', 'pythonImageDigest', 'python_bundle'],
    ['python', 'linux/arm64', 'linux-arm64-python312', 'python-3.12-linux-arm64', 'python.3.12', 'pythonImageDigest', 'python_bundle'],
    ['c', 'linux/amd64', 'linux-amd64-c-gcc14', 'gcc-14-linux-amd64', 'c.gcc14', 'cppImageDigest', 'elf_binary'],
  ]) {
    const profile = findActiveBuildProfile(language, platform);
    assert.deepEqual(profile, { language, platform, imageProfile: name, abiProfile: abi, capability, digestSetting: digest, artifactType: artifact, enabled: true });
    assert.deepEqual(findActiveBuildProfileByName(language, name), profile);
    assert.equal(isActiveBuildLanguage(language), true);
  }
});

test('SPV2 Node profiles remain fail-closed until worker acceptance', () => {
  for (const [language, name, capability] of [
    ['javascript', 'linux-amd64-node24-js', 'javascript.node24'],
    ['typescript', 'linux-amd64-node24-ts59', 'typescript.tsc59'],
  ]) {
    const profile = findRegisteredBuildProfile(language, 'linux/amd64');
    assert.equal(profile.imageProfile, name);
    assert.equal(profile.abiProfile, 'node-24-linux-amd64');
    assert.equal(profile.capability, capability);
    assert.equal(profile.artifactType, 'node_bundle');
    assert.equal(profile.digestSetting, 'nodeImageDigest');
    assert.equal(profile.enabled, false);
    assert.equal(findRegisteredBuildProfile(language, 'linux/arm64'), undefined);
    assert.equal(findActiveBuildProfile(language, 'linux/amd64'), undefined);
    assert.equal(findActiveBuildProfileByName(language, name), undefined);
    assert.equal(isActiveBuildLanguage(language), false);
  }
});

test('SPV2 registry rejects aliases, cross-profile names and invalid platforms', () => {
  for (const language of ['C', 'js', 'ts', 'constructor', '__proto__', '']) {
    assert.equal(findRegisteredBuildProfile(language, 'linux/amd64'), undefined);
    assert.equal(isActiveBuildLanguage(language), false);
  }
  assert.equal(findActiveBuildProfile('c', 'linux/arm64'), undefined);
  assert.equal(findActiveBuildProfile('cpp', 'linux/riscv64'), undefined);
  assert.equal(findActiveBuildProfileByName('cpp', 'linux-amd64-c-gcc14'), undefined);
  assert.equal(findActiveBuildProfileByName('c', 'linux-amd64-node24-js'), undefined);
});

test('SPV2 registry results cannot mutate the trusted catalog', () => {
  const profile = findRegisteredBuildProfile('javascript', 'linux/amd64');
  profile.enabled = true;
  assert.equal(findRegisteredBuildProfile('javascript', 'linux/amd64').enabled, false);
  assert.equal(isActiveBuildLanguage('javascript'), false);
});

test('SPV2 Java and Go profiles remain fail-closed until runtime acceptance', () => {
  for (const [language, platform, name, abi, capability, digest, artifact] of [
    ['java', 'linux/amd64', 'linux-amd64-java-openjdk21', 'openjdk-21-linux-amd64', 'java.openjdk21', 'javaImageDigest', 'jvm_jar'],
    ['java', 'linux/arm64', 'linux-arm64-java-openjdk21', 'openjdk-21-linux-arm64', 'java.openjdk21', 'javaImageDigest', 'jvm_jar'],
    ['go', 'linux/amd64', 'linux-amd64-go', 'go-linux-amd64', 'go.static', 'goImageDigest', 'elf_binary'],
    ['go', 'linux/arm64', 'linux-arm64-go', 'go-linux-arm64', 'go.static', 'goImageDigest', 'elf_binary'],
  ]) {
    const profile = findRegisteredBuildProfile(language, platform);
    assert.deepEqual(profile, { language, platform, imageProfile: name, abiProfile: abi, capability, digestSetting: digest, artifactType: artifact, enabled: false });
    assert.equal(findActiveBuildProfile(language, platform), undefined);
    assert.equal(findActiveBuildProfileByName(language, name), undefined);
    assert.equal(findAdmissibleBuildProfile(language, platform, false), undefined);
    assert.equal(findAdmissibleBuildProfile(language, platform, true), undefined);
    assert.equal(isActiveBuildLanguage(language), false);
  }
  assert.equal(findAdmissibleBuildProfile('java', 'linux/amd64', { javaBuildsEnabled: true })?.imageProfile, 'linux-amd64-java-openjdk21');
  assert.equal(findAdmissibleBuildProfile('java', 'linux/arm64', { javaBuildsEnabled: true }), undefined);
  assert.equal(findAdmissibleBuildProfile('go', 'linux/amd64', { goBuildsEnabled: true })?.imageProfile, 'linux-amd64-go');
  assert.equal(findAdmissibleBuildProfile('go', 'linux/arm64', { goBuildsEnabled: true }), undefined);
  assert.equal(findActiveBuildProfileByName('java', 'linux-amd64-go'), undefined);
  assert.equal(findActiveBuildProfileByName('go', 'linux-amd64-java-openjdk21'), undefined);
  const copy = findRegisteredBuildProfile('java', 'linux/amd64');
  copy.enabled = true;
  assert.equal(findRegisteredBuildProfile('java', 'linux/amd64').enabled, false);
});
