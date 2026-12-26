import axios from 'axios';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PackageInfoResult } from '@/typings';
import { printLog } from '@/utils/common';
import { readLocalFile } from '@/utils/fs-process';
import { decryptWxapkg, needsDecryption } from '@/utils/decrypt-wxapkg';

/** 可选的小程序信息在线接口 ( 需要 API Key, 注册地址: https://open.kainy.cn/register/ ), 未配置时不会发起任何请求 */
const APP_INFO_API = 'https://open.kainy.cn/api/AppidQuery';
const APP_INFO_API_KEY_ENV = 'KAINY_API_KEY';
const APP_INFO_REQUEST_TIMEOUT = 10000;
/** 过于通用、不能当作小程序名称的页面标题 */
const GENERIC_APP_TITLES = new Set(['首页', '主页', 'home', '小程序', '微信', 'wechat', 'weixin']);
/** 本地缓存文件, 用于重复扫描/离线时复用已经获取到的小程序信息 */
const APP_INFO_CACHE_FILE = path.join(os.homedir(), '.wedecode', 'appinfo-cache.json');

type AppInfoCache = Record<string, Partial<PackageInfoResult>>;

let appInfoCache: AppInfoCache | null = null;
let lastAppInfoError = '';
let lastPrintedAppInfoError = '';

function getAppInfoApiKey(): string {
  return (process.env[APP_INFO_API_KEY_ENV] || '').trim();
}

function loadAppInfoCache(): AppInfoCache {
  if (appInfoCache) return appInfoCache;
  appInfoCache = {};
  try {
    const content = readLocalFile(APP_INFO_CACHE_FILE);
    const data = content ? JSON.parse(content) : null;
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      appInfoCache = data;
    }
  } catch (error) {
    appInfoCache = {};
  }
  return appInfoCache;
}

function saveAppInfoCache(appid: string, info: Partial<PackageInfoResult>): void {
  const cache = loadAppInfoCache();
  cache[appid] = info;
  try {
    fs.mkdirSync(path.dirname(APP_INFO_CACHE_FILE), { recursive: true });
    fs.writeFileSync(APP_INFO_CACHE_FILE, JSON.stringify(cache, null, 2));
  } catch (error) {
    // 缓存写入失败不影响主流程
  }
}

function parseAppInfoResponse(data: any, source: string): Partial<PackageInfoResult> {
  if (!data || typeof data !== 'object') {
    throw new Error(`${source} 返回的不是有效 JSON, 接口可能已下线或被拦截`);
  }
  if (data.error) {
    throw new Error(`${source}: ${data.error}`);
  }
  // API返回格式: {code: 0, data: {nickname: "...", appid: "..."}}
  if (data.code === 0 && data.data && data.data.nickname) {
    return data.data;
  }
  throw new Error(`${source} 未返回小程序昵称`);
}

function extractRequestErrorMessage(error: any): string {
  if (error && error.response) {
    const data = error.response.data;
    if (data && typeof data === 'object') {
      if (data.error) return String(data.error);
      if (data.message) return String(data.message);
    }
    if (typeof data === 'string' && /<!doctype|<html/i.test(data)) {
      return `接口被拦截或已下线 (HTTP ${error.response.status})`;
    }
    return `HTTP ${error.response.status}`;
  }
  return (error && error.message) || '未知错误';
}

async function requestRemoteAppInfo(appid: string): Promise<Partial<PackageInfoResult>> {
  const apiKey = getAppInfoApiKey();
  const response = await axios.post(APP_INFO_API, { appid }, {
    timeout: APP_INFO_REQUEST_TIMEOUT,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
    },
  });
  return parseAppInfoResponse(response.data, 'open.kainy.cn');
}

/**
 * 小程序信息工具类
 * 提供获取和更新小程序信息的功能
 */
export class WxAppInfoUtils {
  /**
   * 是否配置了在线查询所需的 API Key ( 未配置时不会发起任何在线请求 )
   */
  static hasApiKey(): boolean {
    return !!getAppInfoApiKey();
  }

  /**
   * 从 wxapkg 包内的 app-config.json 读取小程序标题 ( navigationBarTitleText )
   * 仅依赖 appid 即可本地解密, 不请求任何在线接口
   * @param packPath wxapkg 主包文件路径
   * @param appid 小程序 appid ( 解密密钥由 appid 派生 )
   * @returns 标题, 获取不到返回空字符串
   */
  static getAppTitleFromPackage(packPath: string, appid: string): string {
    try {
      if (!packPath || !appid || !fs.existsSync(packPath)) return '';
      let buffer: Buffer = fs.readFileSync(packPath);
      if (needsDecryption(buffer)) {
        buffer = decryptWxapkg(appid, buffer);
      }
      // 校验 wxapkg 文件头 ( 0xBE ... 0xED )
      if (buffer.length < 18 || buffer.readUInt8(0) !== 0xbe || buffer.readUInt8(13) !== 0xed) return '';
      const indexInfoLength = buffer.readUInt32BE(5) + 18;
      const fileCount = buffer.readUInt32BE(14);
      if (indexInfoLength > buffer.length) return '';
      const indexBuf = buffer.subarray(14, indexInfoLength);
      let offset = 4;
      let appConfigText = '';
      for (let i = 0; i < fileCount; i++) {
        if (offset + 4 > indexBuf.length) break;
        const nameLen = indexBuf.readUInt32BE(offset);
        offset += 4;
        if (offset + nameLen + 8 > indexBuf.length) break;
        const filePath = indexBuf.toString('utf8', offset, offset + nameLen);
        offset += nameLen;
        const fileOff = indexBuf.readUInt32BE(offset);
        offset += 4;
        const fileSize = indexBuf.readUInt32BE(offset);
        offset += 4;
        if (/(^|\/)app-config\.json$/.test(filePath)) {
          if (fileOff + fileSize > buffer.length) return '';
          appConfigText = buffer.toString('utf8', fileOff, fileOff + fileSize);
          break;
        }
      }
      if (!appConfigText) return '';
      const appConfig = JSON.parse(appConfigText);
      const normalizeTitle = (title: any): string => {
        if (typeof title !== 'string') return '';
        const trimmed = title.trim();
        return trimmed && !GENERIC_APP_TITLES.has(trimmed.toLowerCase()) ? trimmed : '';
      };
      const globalTitle = normalizeTitle(appConfig?.global?.window?.navigationBarTitleText);
      if (globalTitle) return globalTitle;
      // 兜底: 入口页面的标题
      const entryPagePath = String(appConfig?.entryPagePath || '');
      const page = appConfig?.page || {};
      const entryPage = page[entryPagePath] || page[entryPagePath.replace(/\.html$/, '')];
      return normalizeTitle(entryPage?.window?.navigationBarTitleText);
    } catch (error) {
      return '';
    }
  }

  /**
   * 从远程API获取小程序信息 ( 优先读本地缓存, 失败返回空对象 )
   * 仅在配置了 KAINY_API_KEY 时才会发起在线请求
   * @param appid 小程序的appid
   * @returns 小程序信息或空对象
   */
  static async getWxAppInfo(appid: string): Promise<Partial<PackageInfoResult>> {
    const cachedInfo = loadAppInfoCache()[appid];
    if (cachedInfo && cachedInfo.nickname) {
      return cachedInfo;
    }
    if (!this.hasApiKey()) {
      return {};
    }
    try {
      printLog(`🔍 正在获取小程序信息: ${appid}`, { isEnd: true });
      const appInfo = await requestRemoteAppInfo(appid);
      saveAppInfoCache(appid, appInfo);
      lastAppInfoError = '';
      printLog(`✅ 成功获取小程序信息: ${appInfo.nickname}`, { isEnd: true });
      return appInfo;
    } catch (error) {
      const message = extractRequestErrorMessage(error);
      lastAppInfoError = message;
      // 批量扫描会并发查询多个 appid, 相同原因只提示一次, 避免刷屏
      if (lastPrintedAppInfoError !== message) {
        lastPrintedAppInfoError = message;
        printLog(`❌ 获取小程序信息失败: ${message}`, { isEnd: true });
      }
      return {};
    }
  }

  /**
   * 最近一次获取小程序信息失败的原因, 供交互提示使用
   */
  static getLastError(): string {
    return lastAppInfoError;
  }

  /**
   * 更新工作区的小程序信息
   * @param workspaceId 工作区ID
   * @param appInfo 小程序信息
   * @param serverPort 服务器端口，默认3000
   */
  static async updateWorkspaceAppInfo(
    workspaceId: string, 
    appInfo: Partial<PackageInfoResult>,
    serverPort: number = 3000
  ): Promise<void> {
    try {
      console.log(`正在更新工作区 ${workspaceId} 的小程序信息`);
      const response = await axios.put(
        `http://localhost:${serverPort}/api/workspaces/${workspaceId}/appinfo`,
        { appInfo },  // 包装在对象中
        {
          timeout: 5000,
          headers: {
            'Content-Type': 'application/json'
          }
        }
      );

      if (response.status === 200) {
        console.log('工作区小程序信息更新成功');
      } else {
        console.error('工作区小程序信息更新失败:', response.statusText);
      }
    } catch (error) {
      console.error('更新工作区小程序信息时发生错误:', error);
    }
  }

  /**
   * 获取并更新小程序信息的完整流程
   * @param workspaceId 工作区ID
   * @param appid 小程序appid
   * @param outputPath 输出路径，用于提取本地信息（已废弃，不再使用）
   * @param serverPort 服务器端口，默认3000
   */
  static async fetchAndUpdateAppInfo(
    workspaceId: string, 
    appid: string,
    outputPath?: string,
    serverPort: number = 3000
  ): Promise<void> {
    // 只从远程API获取信息
    const appInfo = await this.getWxAppInfo(appid);
    
    // 如果有任何信息，就更新工作区
    if (appInfo && Object.keys(appInfo).length > 0) {
      await this.updateWorkspaceAppInfo(workspaceId, appInfo, serverPort);
    }
  }

  /**
   * 从app.json文件中提取appid
   * @param appJsonPath app.json文件路径
   * @returns appid或null
   */
  static extractAppIdFromAppJson(appJsonPath: string): string | null {
    try {
      if (!fs.existsSync(appJsonPath)) {
        return null;
      }

      const appJsonContent = readLocalFile(appJsonPath);
      if (!appJsonContent) {
        return null;
      }

      const appJson = JSON.parse(appJsonContent);
      return appJson.appid || null;
    } catch (error) {
      console.warn('解析app.json失败:', error.message);
      return null;
    }
  }

  /**
   * 从app-config.json文件中提取appid
   * @param appConfigPath app-config.json文件路径
   * @returns appid或null
   */
  static extractAppIdFromConfig(appConfigPath: string): string | null {
    try {
      if (!fs.existsSync(appConfigPath)) {
        return null;
      }

      const appConfigContent = readLocalFile(appConfigPath);
      if (!appConfigContent) {
        return null;
      }

      const appConfig = JSON.parse(appConfigContent);
      return appConfig.appid || appConfig.extAppid || null;
    } catch (error) {
      console.warn('解析app-config.json失败:', error.message);
      return null;
    }
  }

  /**
   * 从多个来源提取小程序ID（只从app.json中提取）
   * @param outputPath 输出路径
   * @returns appid或null
   */
  static extractAppIdFromMultipleSources(outputPath: string): string | null {
    // 首先尝试从app.json中提取
    const appJsonPath = path.join(outputPath, 'app.json');
    let appId = this.extractAppIdFromAppJson(appJsonPath);
    
    if (appId) {
      printLog(`📱 从app.json中找到appid: ${appId}`, { isEnd: true });
      return appId;
    }

    return null;
  }

  /**
   * 尝试从反编译结果中获取并更新小程序信息
   * @param workspaceId 工作区ID
   * @param packInfo 反编译包信息
   * @param serverPort 服务器端口，默认3000
   * @param wxid 用户提供的微信小程序ID，优先使用
   */
  static async tryGetAndUpdateAppInfoFromPack(
    workspaceId: string,
    packInfo: any,
    serverPort: number = 3000,
    wxid?: string | null
  ): Promise<void> {
    if (!workspaceId) return;
    
    try {
      let appid: string | null = null;
      
      // 优先使用用户提供的wxid
      if (wxid && wxid.trim()) {
        appid = wxid.trim();
      } else {
        // 如果用户没有提供wxid，则从反编译结果中提取
        const outputPath = packInfo.pathInfo?.outputPath || packInfo.outputPath;
        appid = this.extractAppIdFromMultipleSources(outputPath);
        if (appid) {
          printLog(`🔍 从反编译文件中发现小程序ID: ${appid}，正在获取详细信息...`, { isEnd: true });
        }
      }
      
      if (appid) {
        await this.fetchAndUpdateAppInfo(workspaceId, appid, undefined, serverPort);
      } else {
        printLog(`⚠️ 未能找到小程序ID，跳过信息获取`, { isEnd: true });
      }
    } catch (error) {
      console.warn('获取小程序信息失败:', error.message);
    }
  }
}