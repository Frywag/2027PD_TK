// EchoTik 服装类目树（精简自 data/echotik-categories.json，仅保留 4 组服装相关类目）。
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_FILE = join(ROOT, 'data', 'echotik-categories.json');

// 仅保留服装相关的一级类目，及其下属服饰类二级白名单（null = 全部保留）
const APPAREL_SPEC = {
  '601152': null, // 女装与女士内衣（全部 9 个二级）
  '824328': null, // 男装与男士内衣（全部 7 个二级）
  '802184': new Set(['802312', '803592', '2337936']), // 儿童时尚：仅男童服饰、女童服饰、儿童东南亚服饰
  '603014': new Set(['834568', '846224']), // 运动与户外：仅运动服饰、泳装&冲浪服&潜水服
};
const APPAREL_ORDER = ['601152', '824328', '802184', '603014'];

const normNode = (n) => ({
  id: String(n.value ?? n.id ?? ''),
  label: String(n.label ?? n.name ?? ''),
  slug: String(n.name_slug ?? n.slug ?? ''),
  children: Array.isArray(n.children) ? n.children.map(normNode) : [],
});

let cachedTree = null;
let cachedFile = '';

export function getApparelCategories({ file = DEFAULT_FILE, force = false } = {}) {
  if (!force && cachedTree && cachedFile === file) return cachedTree;
  if (!existsSync(file)) return [];
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const byId = new Map((Array.isArray(raw) ? raw : []).map((n) => [String(n.value ?? n.id ?? ''), n]));
  const tree = [];
  for (const l1Id of APPAREL_ORDER) {
    const l1Raw = byId.get(l1Id);
    if (!l1Raw) continue;
    const allow = APPAREL_SPEC[l1Id];
    const children = (l1Raw.children || [])
      .filter((c) => !allow || allow.has(String(c.value ?? c.id ?? '')))
      .map(normNode);
    tree.push({
      id: String(l1Raw.value ?? l1Raw.id ?? ''),
      label: String(l1Raw.label ?? l1Raw.name ?? ''),
      slug: String(l1Raw.name_slug ?? l1Raw.slug ?? ''),
      children,
    });
  }
  cachedTree = tree;
  cachedFile = file;
  return tree;
}

/** 给定 1~3 级类目 ID 数组，返回中文路径标签（如 "女装与女士内衣 / 女士连衣裙 / 女士休闲连衣裙"）。 */
export function resolveCategoryLabels(ids = [], tree = getApparelCategories()) {
  const clean = (Array.isArray(ids) ? ids : String(ids || '').split(/[\s,]+/)).map(String).filter(Boolean);
  const labels = [];
  let level = tree;
  for (const id of clean) {
    const hit = (level || []).find((n) => n.id === id);
    if (!hit) break;
    labels.push(hit.label);
    level = hit.children || [];
  }
  return labels;
}
