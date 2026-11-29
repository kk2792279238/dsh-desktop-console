; 自定义安装钩子：1.1.x 是手工拷贝的目录（未打包、源码裸露），
; 升级到 asar 版本后要把这些残留清掉，避免同一目录里存在两套代码。
!macro customInstall
  RMDir /r "$INSTDIR\resources\app"
  Delete "$INSTDIR\debug.log"
  Delete "$INSTDIR\version"
  Delete "$INSTDIR\LICENSE"
!macroend

; 卸载时保留 %APPDATA% 下的配置与日志（deleteAppDataOnUninstall: false），
; 只清理安装目录里可能被用户手动放进去的旧配置。
!macro customUnInstall
  Delete "$INSTDIR\config.json"
!macroend
