Run a bash command in cwd; shell state persists between calls.
A command still running after 60s becomes a background job; read it with `cat proc://<id>`.{% if viewImage %}
View an image: `base64 < file | view-image -`.{% endif %}
