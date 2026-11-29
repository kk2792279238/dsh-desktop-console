; 自定义安装钩子。注意：customInstall 在「文件已复制、快捷方式已创建」之后执行，
; 所以这里只能删不该存在的东西，绝不能删安装包自己刚放进来的文件。
!macro customInstall
  ; 1.1.x 是手工拷贝的目录（未打包、源码裸露），若用户把它装在了同一个目录里，清掉旧形态残留
  RMDir /r "$INSTDIR\resources\app"
  Delete "$INSTDIR\DSH桌面控制台.exe"
  Delete "$INSTDIR\app.ico"
  Delete "$INSTDIR\debug.log"
  Delete "$INSTDIR\version"
  Delete "$INSTDIR\update.json"
!macroend

; 卸载时保留 %APPDATA% 下的配置与日志（deleteAppDataOnUninstall: false），
; 只清理安装目录里可能被用户手动放进去的旧配置。
!macro customUnInstall
  Delete "$INSTDIR\config.json"
!macroend
