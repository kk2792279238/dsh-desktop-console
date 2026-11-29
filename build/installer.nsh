; 自定义安装钩子：1.1.x 是手工拷贝的目录（未打包、源码裸露、exe 名还是无空格的旧名），
; 升级到 asar 版本后要把这些残留清掉，避免同一目录里存在两套代码和一个点开就报错的旧入口。
!macro customInstall
  RMDir /r "$INSTDIR\resources\app"
  Delete "$INSTDIR\DSH桌面控制台.exe"
  Delete "$INSTDIR\DSH 桌面控制台.exe"
  Delete "$INSTDIR\app.ico"
  Delete "$INSTDIR\debug.log"
  Delete "$INSTDIR\version"
  Delete "$INSTDIR\LICENSE"
  Delete "$INSTDIR\update.json"
  ; 旧版在桌面留下的是「exe - 快捷方式」这种手工命名，指向的正是上面被删掉的旧 exe
  Delete "$DESKTOP\DSH桌面控制台.exe - 快捷方式.lnk"
  Delete "$DESKTOP\DSH 桌面控制台.exe - 快捷方式.lnk"
!macroend

; 卸载时保留 %APPDATA% 下的配置与日志（deleteAppDataOnUninstall: false），
; 只清理安装目录里可能被用户手动放进去的旧配置。
!macro customUnInstall
  Delete "$INSTDIR\config.json"
!macroend
