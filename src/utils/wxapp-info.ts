import fs from 'node:fs';
import { decryptWxapkg, needsDecryption } from '@/utils/decrypt-wxapkg';

/** 过于通用、不能当作小程序名称的页面标题 */
const GENERIC_APP_TITLES = new Set(['首页', '主页', 'home', '小程序', '微信', 'wechat', 'weixin']);

/**
 * 小程序信息工具类
 * 完全基于本地 wxapkg 包解析小程序名称, 不访问任何网络接口
 */
export class WxAppInfoUtils {
  /**
   * 从 wxapkg 包内读取小程序名称
   * 1. 优先读取 app-config.json 中的 navigationBarTitleText
   * 2. 小游戏没有页面标题, 尝试读取 project(private).config.json 的 projectname
   * 仅依赖 appid 即可本地解密, 不请求任何在线接口
   * @param packPath wxapkg 主包文件路径
   * @param appid 小程序 appid ( 解密密钥由 appid 派生 )
   * @returns 名称, 获取不到返回空字符串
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
      let projectConfigText = '';
      let appServiceEntry: { fileOff: number; fileSize: number } | null = null;
      const readEntry = (fileOff: number, fileSize: number): string => {
        if (fileOff < 0 || fileSize <= 0 || fileOff + fileSize > buffer.length) return '';
        return buffer.toString('utf8', fileOff, fileOff + fileSize);
      };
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
          appConfigText = readEntry(fileOff, fileSize);
        } else if (!projectConfigText && /(^|\/)project\.(private\.)?config\.json$/.test(filePath)) {
          // 小游戏包没有页面标题, 部分包内保留了开发者工具生成的 projectname, 作为名称兜底
          projectConfigText = readEntry(fileOff, fileSize);
        } else if (!appServiceEntry && /(^|\/)app-service\.js$/.test(filePath)) {
          appServiceEntry = { fileOff, fileSize };
        }
      }
      const normalizeTitle = (title: any): string => {
        if (typeof title !== 'string') return '';
        const trimmed = title.trim();
        return trimmed && !GENERIC_APP_TITLES.has(trimmed.toLowerCase()) ? trimmed : '';
      };
      if (appConfigText) {
        try {
          const appConfig = JSON.parse(appConfigText);
          const globalTitle = normalizeTitle(appConfig?.global?.window?.navigationBarTitleText);
          if (globalTitle) return globalTitle;
          // 兜底: 入口页面的标题
          const entryPagePath = String(appConfig?.entryPagePath || '');
          const page = appConfig?.page || {};
          const entryPage = page[entryPagePath] || page[entryPagePath.replace(/\.html$/, '')];
          const entryTitle = normalizeTitle(entryPage?.window?.navigationBarTitleText);
          if (entryTitle) return entryTitle;
        } catch (error) {
          // app-config.json 解析失败时继续尝试 project 配置
        }
      }
      if (projectConfigText) {
        try {
          const projectConfig = JSON.parse(projectConfigText);
          let projectName = typeof projectConfig?.projectname === 'string' ? projectConfig.projectname.trim() : '';
          if (projectName) {
            try {
              projectName = decodeURIComponent(projectName);
            } catch (error) {
              // 保持原值
            }
            projectName = normalizeTitle(projectName);
            // 过滤 mygame20 / miniprogram-1 之类的开发者工具默认工程名
            const isDefaultProjectName = /^(?:(?:my|new)?game|test|demo|untitled|project|miniprogram|wxapp)[-_ ]?\d*$/i.test(projectName)
              || /^wx[0-9a-f]{16}$/i.test(projectName);
            if (projectName && !isDefaultProjectName) return projectName;
          }
        } catch (error) {
          // ignore
        }
      }
      if (appServiceEntry) {
        try {
          // 部分小程序没有设置全局标题, 但客服消息卡片标题 ( sendMessageTitle ) 里带有应用名称
          const appServiceText = readEntry(appServiceEntry.fileOff, Math.min(appServiceEntry.fileSize, 8 * 1024 * 1024));
          const titleMatch = appServiceText.match(/sendMessageTitle\s*[:=]\s*["']([^"']{2,30})["']/);
          const messageTitle = normalizeTitle(titleMatch ? titleMatch[1] : '');
          if (messageTitle) return messageTitle;
        } catch (error) {
          // ignore
        }
      }
      return '';
    } catch (error) {
      return '';
    }
  }
}
