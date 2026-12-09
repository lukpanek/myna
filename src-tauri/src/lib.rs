mod account_oauth;
mod cookie_login;
mod favicon;
mod mcp_oauth;
mod media;
mod notifications;
mod summary;
mod transcribe;
#[cfg(desktop)]
mod tray;
mod window;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  let builder = tauri::Builder::default();

  // Must be the first plugin: a second launch just brings the running app forward.
  #[cfg(desktop)]
  let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
    window::show_main(app);
  }));

  #[cfg(desktop)]
  let builder = builder
    .plugin(tauri_plugin_autostart::init(
      tauri_plugin_autostart::MacosLauncher::LaunchAgent,
      Some(vec![tray::AUTOSTART_ARG]),
    ))
    .plugin(tauri_plugin_global_shortcut::Builder::new().build())
    .plugin(tauri_plugin_updater::Builder::new().build())
    .plugin(tauri_plugin_process::init())
    .manage(tray::TrayState::default());

  #[cfg(desktop)]
  let builder = builder.plugin(
    tauri_plugin_window_state::Builder::default()
      // Visibility is not restored: the window may be hidden (closed to the dock) at quit.
      .with_state_flags(
        tauri_plugin_window_state::StateFlags::all() & !tauri_plugin_window_state::StateFlags::VISIBLE,
      )
      // Pop-outs are per chat and short-lived; their numbered labels mean nothing next launch.
      .with_filter(|label| label != "cookie-login" && !label.starts_with(window::POPOUT_PREFIX))
      .build(),
  );

  let app = builder
    .plugin(tauri_plugin_notification::init())
    .plugin(tauri_plugin_opener::init())
    .plugin(tauri_plugin_os::init())
    .plugin(window::navigation_guard())
    .manage(media::MediaState::default())
    .manage(favicon::FaviconState::default())
    .register_asynchronous_uri_scheme_protocol(favicon::SCHEME, |ctx, request, responder| {
      favicon::handle(ctx.app_handle().clone(), request, responder);
    })
    .register_asynchronous_uri_scheme_protocol(media::SCHEME, |ctx, request, responder| {
      media::handle(ctx.app_handle().clone(), request, responder);
    })
    .invoke_handler(tauri::generate_handler![
      media::set_media_session,
      media::clear_media_session,
      cookie_login::open_cookie_login,
      mcp_oauth::mcp_oauth,
      mcp_oauth::mcp_oauth_cancel,
      account_oauth::account_oauth_listen,
      account_oauth::account_oauth_wait,
      account_oauth::account_oauth_cancel,
      notifications::notification_permission,
      notifications::native_notify,
      notifications::install_notification_sound,
      transcribe::transcribe_audio,
      summary::summary_status,
      summary::summarize_messages,
      window::set_web_inspector,
      window::title_bar_mouse_down,
      #[cfg(desktop)]
      tray::update_tray,
    ])
    .on_window_event(window::on_window_event)
    .setup(|app| {
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      window::create_main(app.handle())?;
      media::init(app.handle());
      favicon::init(app.handle());
      notifications::init(app.handle());
      #[cfg(target_os = "macos")]
      window::disable_app_nap();
      #[cfg(desktop)]
      tray::hide_main_on_autostart(app.handle());
      Ok(())
    })
    .build(tauri::generate_context!())
    .expect("error while building tauri application");

  app.run(window::on_run_event);
}
