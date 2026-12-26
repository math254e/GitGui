use gitgui_server::{start, ServerConfig};
use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    time::Duration,
};

async fn preflight(address: SocketAddr, origin: &str, method: &str, path: &str) -> String {
    let request = format!(
        "OPTIONS {path} HTTP/1.1\r\nHost: {address}\r\nOrigin: {origin}\r\nAccess-Control-Request-Method: {method}\r\nAccess-Control-Request-Headers: authorization,b3,content-type,traceparent\r\nConnection: close\r\n\r\n"
    );
    tokio::task::spawn_blocking(move || {
        let mut socket = TcpStream::connect_timeout(&address, Duration::from_secs(5)).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        socket.write_all(request.as_bytes()).unwrap();
        let mut response = String::new();
        socket.read_to_string(&mut response).unwrap();
        response
    })
    .await
    .unwrap()
}

fn header<'a>(response: &'a str, name: &str) -> Option<&'a str> {
    response
        .lines()
        .take_while(|line| !line.is_empty())
        .find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case(name).then(|| value.trim())
        })
}

#[tokio::test]
async fn renderer_preflights_allow_effect_tracing_only_for_trusted_origins() {
    let origins = [
        "http://127.0.0.1:1420",
        "gitgui://app",
        "https://custom.example",
    ];
    let server = start(ServerConfig {
        allowed_origins: origins.into_iter().map(str::to_owned).collect(),
        ..ServerConfig::default()
    })
    .await
    .unwrap();
    let address = server.local_addr();
    let mut responses = Vec::new();
    for origin in origins {
        for (method, path) in [
            ("GET", "/.well-known/gitgui/environment"),
            ("POST", "/oauth/token"),
            ("POST", "/api/auth/websocket-ticket"),
        ] {
            responses.push((
                origin,
                method,
                preflight(address, origin, method, path).await,
            ));
        }
    }
    let mut rejected = Vec::new();
    for origin in ["https://untrusted.example", "http://localhost:1420"] {
        rejected.push(preflight(address, origin, "GET", "/health").await);
    }
    server.shutdown().await.unwrap();

    for (origin, method, response) in responses {
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        assert_eq!(
            header(&response, "access-control-allow-origin"),
            Some(origin)
        );
        let headers = header(&response, "access-control-allow-headers").unwrap();
        for expected in ["authorization", "b3", "content-type", "traceparent"] {
            assert!(
                headers
                    .split(',')
                    .any(|header| header.trim().eq_ignore_ascii_case(expected)),
                "missing {expected}: {response}"
            );
        }
        let methods = header(&response, "access-control-allow-methods").unwrap();
        assert!(methods.split(',').any(|allowed| allowed.trim() == method));
    }
    for response in rejected {
        assert!(header(&response, "access-control-allow-origin").is_none());
    }
}
