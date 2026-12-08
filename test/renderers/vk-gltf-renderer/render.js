/* @license
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// Renders a scenario with nvpro-samples' vk_gltf_renderer in headless mode.
// Invoked by render-goldens with the render config JSON as last argument:
// {"scenario": {...}, "outputFile": "..."}

import {spawnSync} from 'child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'fs';
import {tmpdir} from 'os';
import {dirname, join, resolve} from 'path';
import sharp from 'sharp';
import {fileURLToPath} from 'url';

const RENDERER_DIR = dirname(fileURLToPath(import.meta.url));
const EXECUTABLE = process.env.VK_GLTF_RENDERER_EXE || join(
    RENDERER_DIR, '..', '..', '..', 'vk_gltf_renderer', '_bin', 'Release',
    process.platform === 'win32' ? 'vk_gltf_renderer.exe' : 'vk_gltf_renderer');

// Goldens are rendered at twice the scenario dimensions, matching
// DEVICE_PIXEL_RATIO in src/common.ts used for the browser renderers.
const DEVICE_PIXEL_RATIO = 2;

const {scenario, outputFile} = JSON.parse(process.argv[process.argv.length - 1]);

// Place the camera on the scenario's orbit around its target, like the other
// renderers: theta is the azimuth around +Y, phi the polar angle from +Y.
const {target, orbit, verticalFoV} = scenario;
const theta = orbit.theta * Math.PI / 180;
const phi = orbit.phi * Math.PI / 180;
// Unit vector from the target towards the camera.
const direction = [
  Math.sin(phi) * Math.sin(theta),
  Math.cos(phi),
  Math.sin(phi) * Math.cos(theta),
];
const eye = [
  target.x + orbit.radius * direction[0],
  target.y + orbit.radius * direction[1],
  target.z + orbit.radius * direction[2],
];
// Look at a point one unit in front of the eye rather than at the target, so
// that a zero radius (camera placed at the target, e.g. Sponza) still has a
// view direction.
const center = eye.map((value, i) => value - direction[i]);
// The orbit's own up direction. It equals world +Y projected onto the image
// plane, but stays defined when looking straight up or down (phi = 0 or 180),
// where theta then sets the roll like orbit controls.
const up = [
  -Math.cos(phi) * Math.sin(theta),
  Math.sin(phi),
  -Math.cos(phi) * Math.cos(theta),
];
// "{eye}, {center}, {up}, {fov}" with a vertical FoV in degrees; near/far are
// left to the renderer's fit to the scene bounds.
const cameraString = `{${eye.join(', ')}}, {${center.join(', ')}}, {${
    up.join(', ')}}, {${verticalFoV}}`;

// The renderer writes lossless WebP itself (a vk_gltf_renderer from after
// v2026.12; older ones silently write a PNG, which is checked below). A skybox
// scenario needs its alpha dropped afterwards, so it renders into a temporary
// directory first; the others are written straight to the output file.
const tempDirectory = mkdtempSync(join(tmpdir(), 'vk-gltf-renderer-'));
const renderFile = scenario.renderSkybox ?
    join(tempDirectory, 'render.webp') :
    outputFile;

// Scenario paths are relative to the renderer's directory.
const args = [
  '--headless',
  '--size', `${scenario.dimensions.width * DEVICE_PIXEL_RATIO}`,
  `${scenario.dimensions.height * DEVICE_PIXEL_RATIO}`,
  '--scenefile', resolve(RENDERER_DIR, scenario.model),
  '--hdrfile', resolve(RENDERER_DIR, scenario.lighting),
  '--cameraString', cameraString,
  // Render the scene's initial pose: a playing animation restarts the sample
  // accumulation every frame, so --ptMaxSamples would never be reached.
  '--animPlay', '0',
  // 1024 samples per pixel (was 128): with more samples the denoiser keeps
  // faint fine texture detail (e.g. the ABeautifulGame board's normal map
  // grain) instead of treating it as noise.
  // Run until ptMaxSamples is reached; 
  '--frames', '0',
  '--ptMaxSamples', '1024',
  // auto-SPP (adaptive sampling, the Throughput target in headless runs) picks the samples per frame.
  '--ptAdaptiveSampling', '1',
  // Disable the firefly clamp: the default (auto) clips bright but valid
  // specular reflections of the environment and dims glossy surfaces.
  '--ptFireflyClamp', '0',
  '--oidnEnable', '1',
  '--oidnQuality', '2',
  '--renderSystem', '0',
  '--envSystem', '1',
  // Match the tonemapping of the Blender Cycles
  '--tmAutoExposure', '0',
  '--tmMethod', '3',
  '--tmExposure', `${1 / 0.6}`,
  '--tmDither', '0',
  '--output', renderFile,
];

if (!scenario.renderSkybox) {
  args.push('--useSolidBackground', '--solidBackgroundColor', '0', '0', '0');
}

// DLSS-RR is on by default in DLSS builds and writes an opaque alpha, hiding
// the transparent background. Builds without DLSS reject the parameter.
const help = spawnSync(EXECUTABLE, ['--help'], {encoding: 'utf8'});
if (`${help.stdout}${help.stderr}`.includes('dlssEnable')) {
  args.push('--dlssEnable', '0');
}

const result = spawnSync(EXECUTABLE, args, {stdio: 'inherit'});

let status = result.status != null ? result.status : 1;
if (result.error != null) {
  console.error(result.error);
  status = 1;
}

try {
  if (status === 0) {
    // An older renderer saves a PNG next to the requested path instead.
    if (!existsSync(renderFile)) {
      throw new Error(
          `${EXECUTABLE} did not write ${renderFile}: use a vk_gltf_renderer ` +
          `that saves WebP`);
    }
    // Decode from memory: sharp would keep the file open on Windows, which
    // then refuses to remove the temporary directory.
    const renderData = readFileSync(renderFile);
    const {format} = await sharp(renderData).metadata();
    if (format !== 'webp') {
      throw new Error(
          `${EXECUTABLE} wrote ${format}, not WebP: use a vk_gltf_renderer ` +
          `that saves WebP`);
    }
    // The path tracer writes zero alpha wherever a primary ray misses the
    // scene, even though the environment (kept in the WebP's color channels)
    // is there. Drop the alpha to make the skybox visible.
    if (scenario.renderSkybox) {
      await sharp(renderData)
          .removeAlpha()
          .webp({lossless: true, exact: true, effort: 6})
          .toFile(outputFile);
    }
  }
} catch (error) {
  console.error(error);
  status = 1;
} finally {
  rmSync(tempDirectory, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  });
}

process.exit(status);
